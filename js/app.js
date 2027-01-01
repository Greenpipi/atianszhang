/* ============ 应用主逻辑 ============ */
/* 好物状态排序权重：使用中 → 未使用 → 闲置中 → 已弃用 → 已磬用（已弃用/已磬用 始终最后） */
const STATUS_RANK = { '使用中': 0, '未使用': 1, '闲置中': 2, '已弃用': 3, '已磬用': 4 };

/* 旧版季节自动切换会把好物的 status_since 重置为切换当天（已陪伴天数因此显示 1 天）。
 * 缺陷窗口：2026-10-26 18:17（3702a14 起写入 todayStr()）~ 2026-10-27 11:55（5f89928 修复为止）。
 * 该窗口内被自动切换过的好物，status_since 精确等于 2026-10-26 或 2026-10-27 → 即被污染值。 */
const WISH_STATUS_BUG_DATES = ['2026-10-26', '2026-10-27'];
const ROUTE_NAMES = { home: '主页', ledger: '记账本', travel: '旅行账本', bills: '待办账单', wishlist: '好物仓库', stats: '统计', rental: '出租屋', budget: '预算设置', settings: '设置' };
/* 预算表复用标记行（不新增表/列，云端无需 DDL）：
 *   __annual__ + sub=年份  → 年度总预算（amount）
 *   __follow__ + sub=''    → 关注的类目清单（note 存 JSON 数组，元素 "大类::小类"）
 *   __happy__  + sub=''    → 快乐基金（note 存 JSON：{ items: [...] }，每个快乐项独立月存） */
const BUDGET_ANNUAL = '__annual__';
const BUDGET_FOLLOW = '__follow__';
const BUDGET_HAPPY = '__happy__';
const isBudgetMeta = b => b && (b.category === BUDGET_ANNUAL || b.category === BUDGET_FOLLOW || b.category === BUDGET_HAPPY);
const HAPPY_EMOJIS = ['🎁', '✈️', '👗', '🍰', '🎮', '🎧', '🏝️', '🛍️', '🎨', '🎬', '🧋', '🚲'];

/* 一次性数据迁移版本号。loadData 里的历史数据修补（废账本清理 / 重复账本合并 / 模板去重 /
 * 出租屋大类补齐 / 模板元数据回填 / 好物标签补齐）只在版本落后时跑一次，之后整段跳过。
 * 新增或修改迁移逻辑时 +1，老客户端会自动重跑一轮。 */
const DATA_MIGRATION_VERSION = 3;
const App = {
  state: {
    route: 'home',
    ledgers: [], categories: [], records: [], budgets: [], templates: [],
    bills: [],              // 周期性待办账单（独立于 records）
    accounts: [],           // 账户余额快照（每个账户一行，balances 存各期余额）
    reviews: [],            // 统计复盘白板（每个期间一条）
    billsTab: 'due',        // due 本月待付 / all 全部 / overview 今年总览
    currentLedgerId: null,
    ledgerMonth: thisMonth(),
    wish: { sort: 'date-desc', tag: '', cats: [], open: [] },
    home: { view: 'week', anchor: todayStr(), sel: todayStr(), mode: 'calendar' },
    search: { q: '', cats: [], ledgers: [], from: '', to: '' },
    list: { sortKey: 'date', sortDir: 'desc', page: 1 },
    rentalMonth: thisMonth(),
    rentalScope: 'month',   // 出租屋统计范围：month 本月 / year 本年 / all 总计
    stats: { period: 'month', month: thisMonth(), year: String(new Date().getFullYear()), scope: 'ledger', cat: '日常支出', pie: 'expense', tab: 'analysis', openCat: null },
    acct: { mode: 'half', end: null },   // 账户盘点：半年 / 年度，end 为当前展示的最后一期
    settingsLedgerType: 'personal',
    rating: 0,
    loading: false
  },

  /* ---------- 启动 ---------- */
  async init() {
    Store.init();
    this.registerImageCache();
    Store.setHandlers(() => this.onDataChange(), () => this.onAuthChange());
    Store.onCloudMissing = () => this.toast('云端数据表尚未创建，已自动切换为本地记账（在 Supabase 执行建表 SQL 后恢复云同步）', '');
    this.bindChrome();
    this.bindModalScrollGuard();

    // 暖启动：先按上次登录身份 + 本地快照把内容画出来，恢复会话（可能触发网络刷新 token）放到后面
    const warmed = this.paintWarmStart();

    let user = null;
    let sessionFailed = false;
    try { user = await Store.restoreSession(); }
    catch (e) { sessionFailed = true; console.warn(e); }

    window.addEventListener('hashchange', () => this.route());
    // 标签页重新可见时检测是否跨入新月份，触发季节自动切换（非实时轮询）
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (this.state.records.length) this.applySeasonStatus().catch(e => console.warn('季节自动切换失败', e));
        // 回到前台补一次自动付（浏览器后台时定时器可能被节流）
        if (this.autoSettleBills) this.autoSettleBills().catch(e => console.warn('自动付入账失败', e));
      }
    });
    this.updateOnline();
    window.addEventListener('online', () => this.updateOnline());
    window.addEventListener('offline', () => this.updateOnline());

    if (user) { await this.enterApp(warmed); }
    else {
      // 会话确实失效才清掉暖启动标记；网络异常导致的失败保留标记，下次开页仍可秒开
      if (!sessionFailed) Store._forgetUser();
      Store.user = null;
      this.showLogin();
    }
  },

  /* 外链图片本地缓存（sw.js）：只在浏览器本机缓存图片，云端依旧只存链接。
     只影响再次打开/切换筛选时的下载速度；file:// 或不支持 SW 的环境自动跳过。 */
  registerImageCache() {
    try {
      if (!('serviceWorker' in navigator)) return;
      if (!/^https?:$/.test(location.protocol)) return;
      navigator.serviceWorker.register('sw.js').catch(() => { /* 注册失败不影响使用 */ });
    } catch (e) { /* 忽略 */ }
  },

  /* ---------- 暖启动：不等任何网络，先用上次身份 + 本地快照出内容 ---------- */
  paintWarmStart() {
    if (Store.mode !== 'supabase') return false;
    let email = '';
    let raw = null;
    try {
      email = localStorage.getItem('fin_last_user') || '';
      if (!email) return false;
      raw = localStorage.getItem('fin_cache_' + email);
    } catch (e) { return false; }
    if (!raw) return false;
    // 临时身份：仅用于读取该账号的快照并渲染顶栏；真实会话稍后由 restoreSession 覆盖
    Store.user = { id: null, email };
    document.getElementById('login-view').hidden = true;
    document.getElementById('app-view').hidden = false;
    this.primeRoute();
    this.initNavToggle();
    this.paintFromCache();
    // 背景配置单独走网络，绝不能挡住内容
    this.initHero().catch(e => console.warn('背景配置加载失败', e));
    return true;
  },

  bindChrome() {
    const $ = id => document.getElementById(id);
    $('menu-btn').onclick = () => {
      $('sidebar').classList.toggle('open');
      $('sidebar-mask').classList.toggle('show');
    };
    $('sidebar-mask').onclick = () => {
      $('sidebar').classList.remove('open');
      $('sidebar-mask').classList.remove('show');
    };
    document.querySelectorAll('.nav-item').forEach(a => {
      a.addEventListener('click', () => {
        $('sidebar').classList.remove('open');
        $('sidebar-mask').classList.remove('show');
      });
    });
    $('toggle-signup').onclick = () => this.toggleSignup();
    $('login-form').onsubmit = e => { e.preventDefault(); this.doLogin(); };
    this.bindSearchShortcut();
  },

  /* ---------- 在线状态 ---------- */
  updateOnline() {
    const off = !navigator.onLine;
    document.getElementById('offline-banner').hidden = !off;
    this.renderSyncChip();
  },

  renderSyncChip() {
    const chip = document.getElementById('sync-chip');
    const off = !navigator.onLine;
    chip.className = 'sync-chip' + (Store.mode === 'local' ? ' local' : '') + (off ? ' off' : '');
    const label = off ? '离线' : (Store.mode === 'supabase' ? '云端模式' : '本地模式');
    chip.innerHTML = '<span class="sync-dot"></span><span>' + label + '</span>';
    chip.title = off ? '网络已断开' : (Store.mode === 'supabase' ? '数据实时云端同步' : '数据仅保存在本浏览器');
  },

  /* ---------- 登录 ---------- */
  showLogin() {
    document.getElementById('login-view').hidden = false;
    document.getElementById('app-view').hidden = true;
    const tip = document.getElementById('login-mode-tip');
    if (Store.mode === 'supabase') {
      tip.textContent = '使用邮箱登录，数据云端同步 · 行级安全隔离';
    } else {
      tip.textContent = '未检测到 Supabase 配置，当前为本地演示模式（数据仅存本浏览器）';
    }
  },

  toggleSignup() {
    this.state.signup = !this.state.signup;
    const btn = document.getElementById('login-btn');
    const toggle = document.getElementById('toggle-signup');
    btn.textContent = this.state.signup ? '注 册' : '登 录';
    toggle.textContent = this.state.signup ? '已有账号？去登录' : '没有账号？注册一个';
    this._loginErr('');
  },

  _loginErr(msg) {
    const el = document.getElementById('login-error');
    if (!msg) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = msg;
  },

  async doLogin() {
    const email = document.getElementById('login-email').value.trim();
    const pwd = document.getElementById('login-password').value;
    if (!email || !pwd) return this._loginErr('请输入邮箱和密码');
    this._loginErr('');
    const btn = document.getElementById('login-btn');
    btn.disabled = true;
    btn.textContent = '处理中…';
    try {
      if (this.state.signup) {
        const r = await Store.signUp(email, pwd);
        if (r.needConfirm) {
          this._loginErr('注册成功！请先到邮箱完成验证，再返回登录。');
          this.state.signup = false;
          this.toggleSignup();
          return;
        }
        this.toast('注册成功，欢迎使用', 'ok');
      } else {
        await Store.signIn(email, pwd);
        this.toast('登录成功', 'ok');
      }
      await this.enterApp();
    } catch (e) {
      this._loginErr(e.message || '登录失败');
    } finally {
      btn.disabled = false;
      btn.textContent = this.state.signup ? '注 册' : '登 录';
    }
  },

  async onAuthChange() {
    if (!Store.user) this.showLogin();
  },

  /* ---------- 进入应用 ---------- */
  async enterApp(warmed = false) {
    document.getElementById('login-view').hidden = true;
    document.getElementById('app-view').hidden = false;
    // 先按地址栏定位页面：刷新后直接停在当前页，不再先闪一下记账本
    this.primeRoute();
    this.initNavToggle();
    if (!warmed) {
      // 首屏先用本地快照立即渲染，不再等待背景图请求 / 历史迁移 / 云端全量数据
      const hadCache = this.paintFromCache();
      if (!hadCache && this.state.route === 'home') this.renderHomePage(); // 先出骨架，避免白屏
      // 背景配置放后台，晚到也没关系；主页本身不展示头图
      this.initHero().catch(e => console.warn('背景配置加载失败', e));
    }
    // 云端数据（主路径）：其它初始化全部并行，不再串行卡首屏
    await this.loadData();
    // 清单里误填成备注的规格，一次性迁移到 attribute
    this.migrateListRemarksToSpec().catch(e => console.warn('清单备注转规格失败', e));
    // 本地数据一次性上云：放到首屏之后，完成后自动补一次刷新
    this.migrateLocalIfNeeded()
      .then(n => { if (n) this.loadData(); })
      .catch(e => console.warn('本地数据迁移失败', e));
    // 好物数据自动自愈：补定格快照 + 恢复被误重置的已陪伴天数（无需用户任何操作）
    this.autoRepairWishData().then(n => {
      if (n) {
        if (this.state.route === 'wishlist') this.renderWishlist();
        this.toast('已自动修复 ' + n + ' 件好物数据', 'ok');
      }
    }).catch(e => console.warn('好物数据自愈失败', e));
    // 出租屋固定费用迁入待办账单（老数据一次性搬家，幂等）
    if (this.migrateRentalBills) {
      this.migrateRentalBills().then(n => {
        if (n) {
          if (this.state.route === 'rental') this.renderRental();
          this.toast('出租屋固定费用已并入待办账单', 'ok');
        }
      }).catch(e => console.warn('出租屋固定费用迁移失败', e));
    }
    // 季节自动切换：打开应用时执行一次（不阻塞渲染，后台完成）
    this.applySeasonStatus().catch(e => console.warn('季节自动切换失败', e));
    this.route();
    // 快捷指令带 ?quick=1 进来：数据已就绪，直接弹快速记账面板
    this.maybeOpenQuick();
    // 自动付：打开应用先补算一次（服务端 pg_cron 之外的兜底），再展示「已自动支付」通知
    this.startAutoPayWatch();
  },

  /* 自动付巡检：进入应用立即跑一次，之后每 30 分钟、以及页面切回前台时再跑 */
  startAutoPayWatch() {
    if (!this.autoSettleBills) return;
    const run = () => {
      this.autoSettleBills()
        .catch(e => console.warn('自动付入账失败', e))
        .then(() => { if (this.notifyAutoPaid) this.notifyAutoPaid(); });
    };
    run();
    if (this._autoPayTimer) clearInterval(this._autoPayTimer);
    this._autoPayTimer = setInterval(() => {
      if (document.visibilityState === 'visible') run();
    }, 30 * 60 * 1000);
  },

  /* 一次性：把「宜家购物清单」里误填在备注的内容转成规格（attribute） */
  async migrateListRemarksToSpec() {
    const KEY = 'fin_mig_list_remark_spec_v1';
    try { if (localStorage.getItem(KEY)) return 0; } catch (e) { return 0; }
    const targets = this.state.records.filter(r =>
      String(r.list_title || '').indexOf('宜家') >= 0
      && String(r.remark || '').trim()
      && !String(r.attribute || '').trim());
    if (!targets.length) return 0;
    let n = 0;
    for (const r of targets) {
      const spec = String(r.remark).trim();
      try {
        await Store.update('records', r.id, { attribute: spec, remark: '' });
        r.attribute = spec;
        r.remark = '';
        n++;
      } catch (e) { console.warn('备注转规格失败', e); }
    }
    try { localStorage.setItem(KEY, '1'); } catch (e) { /* ignore */ }
    if (n) {
      this._cacheSnapshot();
      this.refreshCurrentView();
      this.toast('已把 ' + n + ' 条清单备注转为规格', 'ok');
    }
    return n;
  },

  /* ---------- 本地数据自动上云（一次性，幂等去重） ---------- */
  async migrateLocalIfNeeded() {
    if (Store.mode !== 'supabase' || !Store.user) return;
    const email = Store.user.email || '';
    const marker = 'fin_migrated_v2_' + email; // v2：旧标记可能是缺陷版逻辑打的，不再采信
    try { if (localStorage.getItem(marker)) return; } catch (e) { return; }
    let db = null;
    try { db = JSON.parse(localStorage.getItem('fin_db_' + email) || 'null'); } catch (e) { /* ignore */ }
    const tables = ['ledgers', 'categories', 'records', 'budgets', 'templates'];
    const hasData = db && typeof db === 'object' && tables.some(t => Array.isArray(db[t]) && db[t].length);
    if (!hasData) { try { localStorage.setItem(marker, '1'); } catch (e) { /* ignore */ } return; }
    try {
      // 云端现状：账本按 name+type 配对复用（种子账本不重复建），其余按自然键/ID 去重
      const [cloudLedgers, cloudCats, cloudBudgets, cloudTpls, cloudRecs] = await Promise.all([
        Store.list('ledgers'), Store.list('categories'), Store.list('budgets'), Store.list('templates'), Store.list('records')
      ]);
      const lidMap = {}; // 本地账本 id → 云端账本 id
      let n = 0;
      const put = async (t, row) => {
        try { await Store.insert(t, row); n++; return true; }
        catch (e) { console.warn('迁移跳过 ' + t, (e && e.message) || e); return false; }
      };
      const clean = r => { const x = { ...r }; delete x.user_id; delete x.created_at; return x; };
      // 本地账本按 name+type 先去重（本地数据历史上也可能有重复，只搬一个，避免云端插出两个同名账本）
      const localLedgers = [];
      const localKey = l => (l.name || '') + '|' + (l.type || 'personal');
      for (const l of (db.ledgers || [])) {
        const kept = localLedgers.find(x => localKey(x) === localKey(l));
        if (kept) { lidMap[l.id] = kept.id; continue; } // 本地重复账本：子数据改挂到保留的那个
        localLedgers.push(l);
      }
      for (const l of localLedgers) {
        const exist = cloudLedgers.find(c => c.name === l.name && (c.type || 'personal') === (l.type || 'personal'));
        if (exist) { lidMap[l.id] = exist.id; continue; }
        if (await put('ledgers', clean(l))) cloudLedgers.push({ ...l }); // 更新快照，防止本地其余同名账本再插一遍
      }
      const hasCat = (lid, name) => cloudCats.some(c => c.ledger_id === lid && c.name === name);
      const hasBudget = (lid, cat, sub) => cloudBudgets.some(b => b.ledger_id === lid && b.category === cat && (b.sub || '') === (sub || ''));
      const hasTpl = (lid, cat, sub) => cloudTpls.some(t => t.ledger_id === lid && t.category === cat && (t.sub || '') === (sub || ''));
      const recIds = new Set(cloudRecs.map(r => r.id));
      for (const c of (db.categories || [])) {
        const lid = lidMap[c.ledger_id] || c.ledger_id;
        if (hasCat(lid, c.name)) continue;
        if (await put('categories', clean({ ...c, ledger_id: lid }))) cloudCats.push({ ...c, ledger_id: lid }); // 回写快照，本地自身重复时不会插出两份
      }
      for (const b of (db.budgets || [])) {
        const lid = lidMap[b.ledger_id] || b.ledger_id;
        if (hasBudget(lid, b.category, b.sub)) continue;
        if (await put('budgets', clean({ ...b, ledger_id: lid }))) cloudBudgets.push({ ...b, ledger_id: lid });
      }
      for (const t of (db.templates || [])) {
        const lid = lidMap[t.ledger_id] || t.ledger_id;
        if (hasTpl(lid, t.category, t.sub)) continue;
        if (await put('templates', clean({ ...t, ledger_id: lid }))) cloudTpls.push({ ...t, ledger_id: lid });
      }
      for (const r of (db.records || [])) {
        if (recIds.has(r.id)) continue; // 已在云端（含此前缺陷版搬过去的）
        await put('records', clean({ ...r, ledger_id: lidMap[r.ledger_id] || r.ledger_id }));
      }
      try { localStorage.setItem(marker, '1'); } catch (e) { /* ignore */ }
      if (n) this.toast('本地数据已同步到云端（' + n + ' 条）', 'ok');
    } catch (e) {
      console.warn('本地数据迁移失败', e);
    }
  },

  /* ---------- 导航栏收起/展开 ---------- */
  initNavToggle() {
    const shell = document.getElementById('app-view');
    const btn = document.getElementById('nav-collapse');
    if (!shell || !btn || this._navBound) return;
    this._navBound = true;
    try { if (localStorage.getItem('fin_nav_collapsed') === '1') shell.classList.add('nav-collapsed'); } catch (e) { /* ignore */ }
    const sync = () => {
      const collapsed = shell.classList.contains('nav-collapsed');
      btn.title = collapsed ? '展开导航栏' : '收起导航栏';
    };
    sync();
    btn.onclick = () => {
      shell.classList.toggle('nav-collapsed');
      try { localStorage.setItem('fin_nav_collapsed', shell.classList.contains('nav-collapsed') ? '1' : '0'); } catch (e) { /* ignore */ }
      sync();
    };
  },

  /* ---------- 每页独立背景头图 ---------- */
  async initHero() {
    const hero = document.getElementById('page-hero');
    if (!hero || this._heroBound) return;
    this._heroBound = true;
    this.heroAdjusting = false;
    // 载入每页配置（map：page -> {img,x,y}），并补齐所有页面默认项
    let map = null;
    try { map = await Store.getHeroMap(); } catch (e) { map = null; }
    this.heroes = {};
    HERO_PAGES.forEach(p => { this.heroes[p] = { img: '', x: 50, y: 50 }; });
    if (map && typeof map === 'object') {
      HERO_PAGES.forEach(p => {
        const h = map[p];
        if (h && typeof h === 'object') {
          this.heroes[p] = {
            img: typeof h.img === 'string' ? h.img : '',
            x: Math.max(0, Math.min(100, Number(h.x) || 50)),
            y: Math.max(0, Math.min(100, Number(h.y) || 50))
          };
        }
      });
    }
    this.applyHero();

    const file = document.getElementById('hero-file');
    const btnChange = document.getElementById('hero-change');
    const btnReset = document.getElementById('hero-reset');
    const btnAdjust = document.getElementById('hero-adjust');
    const hint = document.getElementById('hero-hint');
    const pageKey = () => (this.state && this.state.route) || 'ledger';

    btnChange.onclick = () => file.click();
    file.onchange = async () => {
      const f = file.files && file.files[0];
      if (!f) return;
      try {
        const ph = this.heroes[pageKey()];
        if (!ph) { this.toast('该页面暂不支持自定义背景', 'err'); return; }
        ph.img = await compressImage(f, 1600, 0.82);
        ph.x = 50; ph.y = 50;
        this.saveHero(); this.applyHero();
        this.toast('背景已更换', 'ok');
      } catch (e) { this.toast(e.message || '图片读取失败', 'err'); }
      file.value = '';
    };
    btnReset.onclick = () => {
      const ph = this.heroes[pageKey()];
      if (!ph) { this.toast('该页面暂不支持自定义背景', 'err'); return; }
      ph.img = ''; ph.x = 50; ph.y = 50;
      this.saveHero(); this.applyHero();
      this.toast('已恢复默认背景', 'ok');
    };
    btnAdjust.onclick = () => {
      this.heroAdjusting = !this.heroAdjusting;
      hero.classList.toggle('adjusting', !!this.heroAdjusting);
      hint.hidden = !this.heroAdjusting;
      btnAdjust.textContent = this.heroAdjusting ? '保存位置' : '调整位置';
      if (!this.heroAdjusting) { this.saveHero(); this.toast('位置已保存', 'ok'); }
    };
    // 拖动调整（鼠标 + 触摸统一走 pointer 事件），仅作用于当前页
    let drag = null;
    hero.addEventListener('pointerdown', e => {
      if (!this.heroAdjusting) return;
      if (e.target.closest('.hero-tools')) return; // 工具按钮不触发拖动
      const ph = this.heroes[pageKey()];
      if (!ph) return;
      drag = { sx: e.clientX, sy: e.clientY, x: ph.x, y: ph.y };
      try { hero.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      e.preventDefault();
    });
    hero.addEventListener('pointermove', e => {
      if (!drag) return;
      const ph = this.heroes[pageKey()];
      if (!ph) return;
      const w = hero.clientWidth || 1, h = hero.clientHeight || 1;
      ph.x = Math.max(0, Math.min(100, drag.x - (e.clientX - drag.sx) / w * 100));
      ph.y = Math.max(0, Math.min(100, drag.y - (e.clientY - drag.sy) / h * 100));
      this.applyHero();
    });
    const endDrag = () => { drag = null; };
    hero.addEventListener('pointerup', endDrag);
    hero.addEventListener('pointercancel', endDrag);
  },
  applyHero() {
    const hero = document.getElementById('page-hero');
    if (!hero) return;
    const page = (this.state && this.state.route) || 'ledger';
    const ph = (this.heroes && this.heroes[page]) || { img: '', x: 50, y: 50 };
    hero.style.backgroundImage = 'url("' + (ph.img || HERO_DEFAULT_BG) + '")';
    hero.style.backgroundPosition = ph.x + '% ' + ph.y + '%';
    const r = document.getElementById('hero-reset');
    if (r) r.hidden = !ph.img;
    const a = document.getElementById('hero-adjust');
    if (a) a.textContent = this.heroAdjusting ? '保存位置' : '调整位置';
    hero.classList.toggle('adjusting', !!this.heroAdjusting);
    const hint = document.getElementById('hero-hint');
    if (hint) hint.hidden = !this.heroAdjusting;
  },
  saveHero() {
    Promise.resolve(Store.saveHeroMap(this.heroes)).then(ok => {
      // 云端同步失败时给一次明确提示，避免「以为存上了，换台设备却是默认图」
      if (ok === false && Store.mode === 'supabase' && !this._heroCloudWarned) {
        this._heroCloudWarned = true;
        const m = (Store.lastHeroCloudErr && (Store.lastHeroCloudErr.message || Store.lastHeroCloudErr.code)) || '';
        this.toast('背景已保存到本机，但云端同步失败' + (m ? '：' + m : ''), 'err');
      }
    }).catch(() => { /* ignore */ });
  },

  /* ---------- 一次性数据迁移的版本门闩 ---------- */
  _migKey() {
    return 'fin_data_mig_v_' + ((Store.user && Store.user.email) || 'anon');
  },
  // 已迁到目标版本 → 启动时跳过全部历史修补（省掉全表遍历与多余往返）
  _migrationDone() {
    try { return parseInt(localStorage.getItem(this._migKey()) || '0', 10) >= DATA_MIGRATION_VERSION; }
    catch (e) { return false; }
  },
  // 只在所有迁移都干净跑完后写入；中途抛错/提前 return 则不写，下次启动自动重试
  _commitMigration() {
    try { localStorage.setItem(this._migKey(), String(DATA_MIGRATION_VERSION)); } catch (e) { /* 隐私模式忽略 */ }
  },

  /* ---------- 数据加载 ---------- */
  async loadData(silent = false) {
    if (this.state.loading && silent) return;
    this.state.loading = true;
    this._loadFailed = false;
    try {
      const [ledgers, categories, records, budgets, templates, bills, accounts, reviews] = await Promise.all([
        Store.list('ledgers'), Store.list('categories'), Store.list('records'), Store.list('budgets'), Store.list('templates'),
        Store.listBills().catch(e => { console.warn('待办账单加载失败（不影响账册）', e); return []; }),
        Store.listAccounts().catch(e => { console.warn('账户盘点加载失败（不影响账册）', e); return []; }),
        Store.listReviews().catch(e => { console.warn('复盘白板加载失败（不影响账册）', e); return []; })
      ]);
      let changed = false;
      if (!ledgers.length) {
        for (const l of DEFAULT_LEDGERS) await Store.insert('ledgers', l);
        changed = true;
      }
      /* 下面三段是一次性历史数据修补：版本落后时才跑，正常启动整段跳过 */
      const needMig = !this._migrationDone();
      if (needMig) {
      // 迁移 1：旧版数据清理 —— 出租屋曾是独立账本，现改为主账本的记录标记
      const staleRental = ledgers.filter(l => l.type === 'rental');
      if (staleRental.length) {
        const ops = [];
        for (const l of staleRental) {
          for (const r of records.filter(x => x.ledger_id === l.id)) ops.push(Store.remove('records', r.id));
          for (const c of categories.filter(x => x.ledger_id === l.id)) ops.push(Store.remove('categories', c.id));
          for (const b of budgets.filter(x => x.ledger_id === l.id)) ops.push(Store.remove('budgets', b.id));
          ops.push(Store.remove('ledgers', l.id));
        }
        await Promise.all(ops); // 并行清理，避免串行多个来回（弱网下登录要等很久）
        changed = true;
      }
      // 同名同类型账本合并（历史迁移 bug 曾造成云端重复账本：保留最早的一个，
      // 把重复账本的分类/记录/预算/模板并过去后删除；分类同名则记录改挂后跳过）
      const dupKey = l => (l.name || '') + '|' + (l.type || 'personal');
      const keepMap = {};
      const dupLedgers = [];
      for (const l of ledgers) {
        if (keepMap[dupKey(l)]) dupLedgers.push(l);
        else keepMap[dupKey(l)] = l;
      }
      if (dupLedgers.length) {
        const movedCats = [], movedTpls = []; // 已改挂到保留账本的（内存数组不随 update 更新，靠它们防同批重复）
        for (const d of dupLedgers) {
          const keep = keepMap[dupKey(d)];
          const ops = []; // 同一账本的子数据并行改挂/删除，最后并行提交
          for (const c of categories.filter(x => x.ledger_id === d.id)) {
            const dupInKeep = categories.some(x => x.ledger_id === keep.id && x.name === c.name) || movedCats.some(x => x.name === c.name);
            if (dupInKeep) {
              ops.push(Store.remove('categories', c.id)); // 保留侧已有同名分类
            } else {
              ops.push(Store.update('categories', c.id, { ledger_id: keep.id }));
              movedCats.push(c);
            }
          }
          for (const r of records.filter(x => x.ledger_id === d.id)) ops.push(Store.update('records', r.id, { ledger_id: keep.id }));
          for (const b of budgets.filter(x => x.ledger_id === d.id)) ops.push(Store.update('budgets', b.id, { ledger_id: keep.id }));
          for (const t of templates.filter(x => x.ledger_id === d.id)) {
            const sameTpl = x => x.category === t.category && (x.sub || '') === (t.sub || '');
            const dupInKeep = templates.some(x => x.ledger_id === keep.id && sameTpl(x)) || movedTpls.some(sameTpl);
            if (dupInKeep) {
              ops.push(Store.remove('templates', t.id)); // 保留侧已有同模板（category+sub 相同）
            } else {
              ops.push(Store.update('templates', t.id, { ledger_id: keep.id }));
              movedTpls.push(t);
            }
          }
          ops.push(Store.remove('ledgers', d.id));
          await Promise.all(ops);
        }
        changed = true;
      }
      // 快捷模板去重：同一账本下 category+sub 只保留一条（历史迁移/账本合并曾造成重复，
      // 表现为设置页「快捷模板」一长条重复 n 个）；优先保留元数据完整的一条，其余删除
      {
        const tplKeep = {};
        const dupTpls = [];
        for (const t of templates) {
          const k = (t.ledger_id || '') + '|' + (t.category || '') + '|' + (t.sub || '');
          const kept = tplKeep[k];
          if (!kept) { tplKeep[k] = t; continue; }
          const full = x => x.label && x.section && x.emoji;
          if (full(t) && !full(kept)) { dupTpls.push(kept); tplKeep[k] = t; }
          else dupTpls.push(t);
        }
        if (dupTpls.length) {
          const dead = new Set(dupTpls.map(t => t.id));
          // 并行删除 + 同步裁剪内存数组：n 条重复只花一个来回，且不再触发整体重载
          //（串行删除时弱网下登录光等删除就要几十秒——用户实测「加载那么慢」的直接原因）
          await Promise.all(dupTpls.map(t => Store.remove('templates', t.id)));
          templates.splice(0, templates.length, ...templates.filter(t => !dead.has(t.id)));
        }
      }
      }   // end if (needMig)：迁移 1–3

      if (!categories.length) {
        const ls = await Store.list('ledgers');
        for (const l of ls) {
          const defs = DEFAULT_CATEGORIES[l.type] || [];
          for (const c of defs) await Store.insert('categories', { ledger_id: l.id, name: c.name, kind: c.kind, subs: c.subs });
        }
        changed = true;
      } else if (needMig) {
        // 迁移 4：老用户补「出租屋」大类
        const personal = (await Store.list('ledgers')).find(l => l.type === 'personal') || ledgers[0];
        if (personal && !categories.some(c => c.ledger_id === personal.id && c.name === RENTAL_CAT)) {
          const def = (DEFAULT_CATEGORIES.personal || []).find(c => c.name === RENTAL_CAT);
          if (def) { await Store.insert('categories', { ledger_id: personal.id, name: def.name, kind: def.kind, subs: def.subs }); changed = true; }
        }
      }
      if (!templates.length) {
        const ls = await Store.list('ledgers');
        for (const t of DEFAULT_TEMPLATES) {
          const l = ls.find(x => x.type === t.ledger);
          if (l) await Store.insert('templates', { ledger_id: l.id, category: t.category, sub: t.sub, label: t.label, section: t.section, emoji: t.emoji });
        }
        changed = true;
      }
      // 迁移 5：老模板补 label/section/emoji（此前缺列被剥离入库的模板，按 category+sub 回填默认值；每会话只试一次防递归）
      if (needMig && !this._tplMetaMigrated && templates.length && templates.some(t => !t.label || !t.section || !t.emoji)) {
        this._tplMetaMigrated = true;
        let fixed = 0;
        for (const t of templates) {
          const def = DEFAULT_TEMPLATES.find(d => d.category === t.category && d.sub === t.sub);
          if (!def || (t.label && t.section && t.emoji)) continue;
          if (await Store.update('templates', t.id, { label: def.label, section: def.section, emoji: def.emoji })) fixed++;
        }
        if (fixed) changed = true;
      }
      if (changed) return this.loadData(silent);

      // 迁移 6：好物仓库多标签迁移 —— 老数据无 tags 字段，按分类名匹配补默认标签（每次会话最多尝试一次，防止缺列时无限递归）
      if (needMig) {
        const needTags = !this._wishTagsMigrated && records.filter(r => r.favorite && r.tags == null);
        if (needTags.length) {
          this._wishTagsMigrated = true;
          for (const r of needTags) await Store.update('records', r.id, { tags: legacyGoodsTags(r) });
          changed = true;
        }
        if (changed) return this.loadData(silent);
        this._commitMigration();   // 全部干净通过 → 记下版本号，之后启动不再进这些分支
      }

      // 云端列表不含 images，直接整体替换会让卡片瞬间「图片消失」再等一轮网络才回来。
      // 把内存里已取到的图片按 id 带到新记录上，刷新时图片不再闪空。
      const prevImgs = new Map();
      (this.state.records || []).forEach(r => {
        if (!r || !r.id) return;
        const imgs = this.recImages(r);
        if (imgs.length) prevImgs.set(r.id, { imgs, loaded: r._imgLoaded === true });
      });
      if (prevImgs.size) {
        records.forEach(r => {
          const hit = prevImgs.get(r.id);
          if (!hit) return;
          if (!this.recImages(r).length) r.images = hit.imgs;
          if (hit.loaded) r._imgLoaded = true;
        });
      }

      this.state.ledgers = ledgers;
      this.state.categories = categories;
      this.state.records = records;
      this.state.budgets = budgets;
      this.state.templates = templates;
      this.state.bills = bills || [];
      this.state.accounts = accounts || [];
      this.state.reviews = reviews || [];
      this.checkListColumns();
      this._cacheSnapshot();
      if (!this.state.currentLedgerId || !ledgers.find(l => l.id === this.state.currentLedgerId)) {
        const personal = ledgers.filter(l => l.type === 'personal');
        // 优先选挂着分类的个人账本（历史重复账本遗留时，避免选到空账本导致「大类小类无选项」）
        const withCats = personal.find(l => categories.some(c => c.ledger_id === l.id));
        this.state.currentLedgerId = (withCats || personal[0] || ledgers[0] || {}).id || null;
      }
      this.renderChrome();
      if (!silent) this.renderView();
      else if (!document.querySelector('.modal-mask')) this.renderView();
    } catch (e) {
      this._loadFailed = true;
      this._loadError = e;
      this.toast(e.message || '数据加载失败', 'err');
      if (this.state.route === 'home') this.renderHomePage();
    } finally {
      this.state.loading = false;
    }
  },

  /* 清单分组所需的云端列缺失时给出一次性提示（否则保存会静默退化成普通单笔） */
  checkListColumns() {
    if (Store.mode !== 'supabase') return;
    const miss = Store.missingCol('records', 'list_id') || Store.missingCol('records', 'list_title');
    if (!miss) { this._listSchemaOk = true; return; }
    this._listSchemaOk = false;
    if (this._listHinted) return;
    this._listHinted = true;
    this.toast('清单分组未启用：请到 设置 → 云端同步 → 重新执行一次建表 SQL（自动补 list_id / list_title）', 'err');
  },

  /* ---------- 本地快照缓存（离线优先秒开） ---------- */
  _cacheKey() {
    try { return 'fin_cache_' + (Store.user ? (Store.user.email || '') : ''); } catch (e) { return ''; }
  },
  _clearCache() {
    try { const k = this._cacheKey(); if (k) localStorage.removeItem(k); } catch (e) {}
  },
  _cacheSnapshot() {
    try {
      const key = this._cacheKey();
      if (!key || Store.mode !== 'supabase' || !Store.user) return;
      // 图片链接只有几十字节，存进快照可以让刷新后第一帧就显示缩略图，不再先空一下；
      // base64 dataURL 单张几十 KB，仍然剔除，避免把 localStorage 撑爆。
      const isLink = s => typeof s === 'string' && s.length > 0 && s.length < 600;
      const lightRecords = this.state.records.map(r => {
        const imgs = Array.isArray(r.images) ? r.images : null;
        const keepImgs = imgs && imgs.length && imgs.every(isLink);
        const one = typeof r.image === 'string' ? r.image : '';
        const keepOne = isLink(one);
        if (r.images == null && r.image == null && r._imgLoaded == null) return r;
        const x = { ...r };
        if (!keepImgs) delete x.images;
        if (!keepOne) delete x.image;
        delete x._imgLoaded;
        return x;
      });
      const snap = {
        ts: Date.now(),
        ledgers: this.state.ledgers, categories: this.state.categories,
        records: lightRecords, budgets: this.state.budgets, templates: this.state.templates,
        bills: this.state.bills,
        accounts: this.state.accounts,
        reviews: this.state.reviews,
        currentLedgerId: this.state.currentLedgerId
      };
      localStorage.setItem(key, JSON.stringify(snap));
    } catch (e) {
      // 容量超限：清掉旧快照 —— 旧版快照把 base64 图片一并存了进来（单条可达数 MB），
      // 留着会让每次刷新都去解析一个超大字符串，比没有缓存还慢
      try { localStorage.removeItem(this._cacheKey()); } catch (e2) { /* ignore */ }
    }
  },
  // 用上次成功的快照即时渲染，避免每次刷新都等云端往返；返回是否命中缓存
  paintFromCache() {
    try {
      const key = this._cacheKey();
      if (!key) return false;
      const raw = localStorage.getItem(key);
      if (!raw) return false;
      // 旧版快照把 base64 图片一起存了进来（单个账号可达十几 MB）：解析它比不用缓存还慢，
      // 直接丢弃让本次走网络，随后 loadData 会写回不含图片的轻量快照
      if (raw.length > 4000000) { try { localStorage.removeItem(key); } catch (e2) { /* ignore */ } return false; }
      const s = JSON.parse(raw);
      if (!s || !Array.isArray(s.records)) return false;
      this.state.ledgers = s.ledgers || [];
      this.state.categories = s.categories || [];
      this.state.records = s.records || [];
      this.state.budgets = s.budgets || [];
      this.state.templates = s.templates || [];
      this.state.bills = s.bills || [];
      this.state.accounts = s.accounts || [];
      this.state.reviews = s.reviews || [];
      const valid = s.currentLedgerId && this.state.ledgers.some(l => l.id === s.currentLedgerId);
      this.state.currentLedgerId = valid ? s.currentLedgerId : (this.state.ledgers[0] && this.state.ledgers[0].id) || null;
      this.renderChrome();
      this.renderView();
      return true;
    } catch (e) { return false; }
  },

  /* ---------- 乐观写入：本地立即生效，云端后台同步 ---------- */
  /* 写完后只重绘当前页；原先保存/删除要等 6 张表全量拉完才变化，所以感觉要好几秒 */
  refreshCurrentView() {
    const r = this.state.route;
    if (r === 'home') this.renderHomePage();
    else if (r === 'ledger') this.refreshLedgerPane();
    else if (r === 'wishlist') this.renderWishlist();
    else if (r === 'rental') this.renderRental();
    else if (r === 'stats') this.renderStats();
    else if (r === 'budget') this.renderBudget();
    else if (r === 'travel' && window.Travel) window.Travel.render();
    else if (r === 'bills' && this.renderBills) this.renderBills();
  },
  /* 新增：先插入内存并立即渲染，服务端返回后用真实行替换临时行；失败则回滚 */
  optimisticAdd(payload) {
    const rec = { ...payload, id: uid(), created_at: new Date().toISOString(), _pending: true };
    this.state.records.push(rec);
    this._cacheSnapshot();
    this.refreshCurrentView();
    Store.insert('records', payload).then(row => {
      const i = this.state.records.indexOf(rec);
      if (row && row.id) {
        if (i >= 0) { row._imgLoaded = true; this.state.records[i] = row; }
        else if (!this.state.records.some(x => x.id === row.id)) this.state.records.push(row);
        // 临时 id → 云端真实 id：同步旅行账册里的关联
        if (window.Travel && window.Travel.rebindRecordId) window.Travel.rebindRecordId(rec.id, row.id);
      }
      this._cacheSnapshot();
      this.refreshCurrentView();
    }).catch(e => {
      this.state.records = this.state.records.filter(x => x !== rec);
      if (window.Travel && window.Travel.unlinkRecord) window.Travel.unlinkRecord(rec.id);
      this._cacheSnapshot();
      this.refreshCurrentView();
      this.toast('保存失败：' + ((e && e.message) || e), 'err');
    });
    return rec;
  },
  /* 删除：先从内存移除并立即渲染，云端删除失败再放回原位 */
  optimisticRemove(rid) {
    const idx = this.state.records.findIndex(r => r.id === rid);
    if (idx < 0) return;
    // 删除账单时同步取消旅行账册里的关联（只解除关联，不动旅行册里的其他数据）
    if (window.Travel && window.Travel.unlinkRecord) window.Travel.unlinkRecord(rid);
    const removed = this.state.records.splice(idx, 1)[0];
    this._cacheSnapshot();
    this.refreshCurrentView();
    Store.remove('records', rid).catch(e => {
      this.state.records.splice(Math.min(idx, this.state.records.length), 0, removed);
      this._cacheSnapshot();
      this.refreshCurrentView();
      this.toast('删除失败：' + ((e && e.message) || e), 'err');
    });
  },

  onDataChange() {
    if (!Store.user) return;
    // 有弹窗或正在输入时仅静默刷新数据，避免打断
    const ae = document.activeElement;
    const typing = ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName);
    this.loadData(true);
    if (!typing && !document.querySelector('.modal-mask')) this.renderView();
  },

  /* ---------- 路由 ---------- */
  /* 地址栏 → 页面 key（无 hash 时归一到记账本并写回地址） */
  routeKey() {
    if (!location.hash || location.hash === '#/') location.hash = '#/home';
    const r = (location.hash || '#/home').replace('#/', '') || 'home';
    return ROUTE_NAMES[r] ? r : 'home';
  },

  /* 进入应用的最早一刻就把外壳切到当前页（只切视图与标题，不渲染内容），数据到位后再走 route() 完整渲染 */
  primeRoute() {
    this.state.route = this.routeKey();
    const on = this.state.route;
    document.getElementById('page-title').textContent = ROUTE_NAMES[on];
    document.getElementById('app-view').dataset.route = on;
    document.querySelectorAll('.nav-item').forEach(a => {
      a.classList.toggle('active', a.dataset.route === on);
    });
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + on));
  },

  route() {
    if (this.state.route === 'stats' && this.routeKey() !== 'stats') { this._flushReviewSave(); this._cleanupReviewUI(); }
    this.state.route = this.routeKey();
    document.getElementById('page-title').textContent = ROUTE_NAMES[this.state.route];
    document.getElementById('app-view').dataset.route = this.state.route;
    document.querySelectorAll('.nav-item').forEach(a => {
      a.classList.toggle('active', a.dataset.route === this.state.route);
    });
    this.heroAdjusting = false; this.applyHero(); // 切换页面：加载该页自己的背景与位置
    this.renderChrome();
    this.renderView();
    this.renderSearchUI();
    window.scrollTo({ top: 0 });
  },

  renderChrome() {
    this.renderSyncChip();
    // 账本切换
    const sw = document.getElementById('ledger-switch');
    sw.innerHTML = this.state.ledgers.map(l =>
      '<button data-lid="' + l.id + '" class="' + (l.id === this.state.currentLedgerId ? 'active' : '') + '">' + esc(l.name) + '</button>'
    ).join('');
    sw.querySelectorAll('button').forEach(b => {
      b.onclick = () => {
        this.state.currentLedgerId = b.dataset.lid;
        this.renderChrome();
        this.renderView();
      };
    });
    // 用户信息
    const uc = document.getElementById('user-chip');
    const email = Store.user ? Store.user.email : '';
    uc.innerHTML = '<div class="avatar">' + esc(email.slice(0, 1).toUpperCase()) + '</div><span class="mail">' + esc(email) + '</span>';
    uc.title = '点击退出登录';
    uc.style.cursor = 'pointer';
    uc.onclick = () => this.confirmDialog('退出登录', '确定要退出当前账号吗？').then(ok => { if (ok) { this._clearCache(); Store.signOut(); } });
    // 侧栏底部
    document.getElementById('sidebar-foot').innerHTML =
      (Store.mode === 'supabase' ? '☁ 云端模式 · 实时同步' : '📦 本地模式') + '<br>' + esc(email);
    // 待办账单未处理红点（bills.js 提供）
    if (this.updateBillsBadge) this.updateBillsBadge();
  },

  renderView() {
    const map = {
      home: () => this.renderHomePage(),
      ledger: () => this.renderLedger(),
      travel: () => { if (window.Travel) window.Travel.render(); },
      bills: () => this.renderBills(),
      wishlist: () => this.renderWishlist(),
      stats: () => this.renderStats(),
      rental: () => this.renderRental(),
      budget: () => this.renderBudget(),
      settings: () => this.renderSettings()
    };
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    const view = document.getElementById('view-' + this.state.route);
    view.classList.add('active');
    (map[this.state.route] || (() => {})).call(this);
  },

  /* ---------- 通用查询助手 ---------- */
  curLedger() { return this.state.ledgers.find(l => l.id === this.state.currentLedgerId) || null; },
  catsOf(ledgerId) { return this.state.categories.filter(c => c.ledger_id === ledgerId); },
  catByName(ledgerId, name) { return this.catsOf(ledgerId).find(c => c.name === name) || null; },
  kindOf(ledgerId, catName) {
    const c = this.catByName(ledgerId, catName);
    return c ? c.kind : 'expense';
  },
  recsOf(ledgerId) { return this.state.records.filter(r => r.ledger_id === ledgerId); },
  budgetOf(ledgerId, category, sub) {
    return this.state.budgets.find(b => b.ledger_id === ledgerId && b.category === category && b.sub === sub) || null;
  },
  monthUsed(ledgerId, category, sub, month) {
    return this.recsOf(ledgerId)
      .filter(r => monthOf(r.date) === month && r.category === category && r.sub === sub)
      .reduce((s, r) => s + (Number(r.amount) || 0), 0);
  },
  /* 大类本月支出（不含收入） */
  catMonthUsed(ledgerId, category, month) {
    return this.recsOf(ledgerId)
      .filter(r => monthOf(r.date) === month && r.category === category && (r.kind || this.kindOf(ledgerId, category)) !== 'income')
      .reduce((s, r) => s + (Number(r.amount) || 0), 0);
  },
  /* 大类月预算：优先取大类自身的月预算，未设置时用小类月预算合计 */
  budgetCatMonthly(ledgerId, catName) {
    const c = this.catByName(ledgerId, catName);
    if (!c) return 0;
    const own = this.budgetOf(ledgerId, catName, '');
    const ownV = own ? Number(own.amount) || 0 : 0;
    if (ownV > 0) return ownV;
    return (c.subs || []).reduce((s, sub) => {
      const b = this.budgetOf(ledgerId, catName, sub);
      return s + (b ? Number(b.amount) || 0 : 0);
    }, 0);
  },
  /* 全账本月预算合计（收入类目不参与预算） */
  budgetMonthlyPlan(ledgerId) {
    return this.catsOf(ledgerId)
      .filter(c => c.kind !== 'income')
      .reduce((s, c) => s + this.budgetCatMonthly(ledgerId, c.name), 0);
  },

  /* ---------- 月度汇总卡片 ---------- */
  monthSummary(ledgerId, month) {
    const recs = this.recsOf(ledgerId).filter(r => monthOf(r.date) === month);
    let income = 0, expense = 0;
    recs.forEach(r => {
      const kind = r.kind || this.kindOf(ledgerId, r.category);
      if (kind === 'income') income += Number(r.amount) || 0; else expense += Number(r.amount) || 0;
    });
    return { income, expense, balance: income - expense, count: recs.length };
  },

  budgetAlerts(ledgerId, month) {
    const alerts = [];
    this.state.budgets.filter(b => b.ledger_id === ledgerId && !isBudgetMeta(b)).forEach(b => {
      const used = this.monthUsed(ledgerId, b.category, b.sub, month);
      const limit = Number(b.amount) || 0;
      if (limit <= 0) return;
      const pct = used / limit;
      if (pct > 1) alerts.push({ ...b, used, limit, pct, level: 'over' });
      else if (pct >= 0.8) alerts.push({ ...b, used, limit, pct, level: 'warn' });
    });
    return alerts.sort((a, b2) => b2.pct - a.pct);
  },

  /* ---------- 年度总控 / 关注类目 ---------- */
  // 全年汇总（含未关注类目，保证年度已用与统计口径一致）
  yearSummary(ledgerId, year) {
    const y = String(year);
    const recs = this.recsOf(ledgerId).filter(r => (r.date || '').slice(0, 4) === y);
    let income = 0, expense = 0;
    recs.forEach(r => {
      const kind = r.kind || this.kindOf(ledgerId, r.category);
      if (kind === 'income') income += Number(r.amount) || 0; else expense += Number(r.amount) || 0;
    });
    return { income, expense, balance: income - expense, count: recs.length };
  },
  annualRow(ledgerId, year) {
    return this.state.budgets.find(b => b.ledger_id === ledgerId && b.category === BUDGET_ANNUAL && b.sub === String(year)) || null;
  },
  annualBudgetOf(ledgerId, year) {
    const b = this.annualRow(ledgerId, year);
    return b ? Number(b.amount) || 0 : 0;
  },
  // 关注类目：["大类::小类", ...]；未保存过则沿用已有月度预算的类目（老数据平滑过渡）
  followKeys(ledgerId) {
    const row = this.state.budgets.find(b => b.ledger_id === ledgerId && b.category === BUDGET_FOLLOW && !b.sub);
    if (row) {
      try {
        const arr = JSON.parse(row.note || '[]');
        if (Array.isArray(arr)) return arr.filter(x => typeof x === 'string');
      } catch (e) { /* 脏数据按未配置处理 */ }
      return [];
    }
    const legacy = this.state.budgets
      .filter(b => b.ledger_id === ledgerId && !isBudgetMeta(b) && Number(b.amount) > 0)
      .map(b => b.category + '::' + b.sub);
    return [...new Set(legacy)];
  },
  async saveFollowKeys(keys) {
    const lid = this.state.currentLedgerId;
    if (!lid) return;
    const row = this.state.budgets.find(b => b.ledger_id === lid && b.category === BUDGET_FOLLOW && !b.sub);
    const note = JSON.stringify([...new Set(keys)]);
    if (row) await Store.update('budgets', row.id, { note });
    else await Store.insert('budgets', { ledger_id: lid, category: BUDGET_FOLLOW, sub: '', amount: 0, month: '', note });
  },

  /* ---------- 快乐基金（滚存预算：没花完的月度预算自动攒起来） ----------
   * 每项 = 每月预算 + 关联类目集合 + 起始月
   *   关联类目 key："大类::"（整个大类）或 "大类::小类"
   *   余额 = 每月预算 × 已过月数 − 关联类目在区间内的实际支出（含本月）
   * 余额不落库，全部从 records 实时推导：旅游这种跨多个类目/多笔账单的消费也能正确扣减 */
  happyRow(ledgerId) {
    return this.state.budgets.find(b => b.ledger_id === ledgerId && b.category === BUDGET_HAPPY && !b.sub) || null;
  },
  happyItems(ledgerId) {
    const row = this.happyRow(ledgerId);
    if (!row) return [];
    let arr = [];
    try {
      const d = JSON.parse(row.note || '{}');
      arr = Array.isArray(d.items) ? d.items.filter(x => x && x.name) : [];
    } catch (e) { return []; }
    const cur = thisMonth();
    // 老版本（target/saved/单个 cat+sub）平滑过渡到「类目集合 + 起始月」
    return arr.map(it => ({
      ...it,
      monthly: Number(it.monthly) || 0,
      target: Number(it.target) || 0,
      startMonth: /^\d{4}-\d{2}$/.test(it.startMonth || '') ? it.startMonth : (it.acc || cur),
      keys: Array.isArray(it.keys) ? it.keys.filter(k => typeof k === 'string' && k.indexOf('::') > 0) : (it.cat ? [it.cat + '::' + (it.sub || '')] : [])
    }));
  },
  async saveHappyItems(ledgerId, items) {
    const row = this.happyRow(ledgerId);
    const note = JSON.stringify({ items });
    if (row) {
      await Store.update('budgets', row.id, { note });
      row.note = note;
    } else {
      const created = await Store.insert('budgets', { ledger_id: ledgerId, category: BUDGET_HAPPY, sub: '', amount: 0, month: '', note });
      if (created) this.state.budgets.push(created);
    }
  },
  _happyMatch(keys, rec) {
    const cat = rec.category || '';
    const sub = rec.sub || '';
    return keys.indexOf(cat + '::') >= 0 || keys.indexOf(cat + '::' + sub) >= 0;
  },
  /* 某项的滚存账：累计预算、累计已花、本月已花、余额 */
  happyStats(ledgerId, it) {
    const cur = thisMonth();
    const start = it.startMonth && it.startMonth <= cur ? it.startMonth : cur;
    const [sy, sm] = start.split('-').map(Number);
    const [cy, cm] = cur.split('-').map(Number);
    const months = Math.max(1, (cy - sy) * 12 + (cm - sm) + 1);
    const monthly = Number(it.monthly) || 0;
    const total = Math.round(monthly * months * 100) / 100;
    const keys = Array.isArray(it.keys) ? it.keys : [];
    let spent = 0, thisMonthSpent = 0;
    this.recsOf(ledgerId).forEach(r => {
      const m = monthOf(r.date);
      if (!m || m < start || m > cur) return;
      if ((r.kind || this.kindOf(ledgerId, r.category)) === 'income') return;
      if (!this._happyMatch(keys, r)) return;
      const a = Number(r.amount) || 0;
      spent += a;
      if (m === cur) thisMonthSpent += a;
    });
    return {
      months, monthly, total,
      spent: Math.round(spent * 100) / 100,
      thisMonthSpent: Math.round(thisMonthSpent * 100) / 100,
      balance: Math.round((total - spent) * 100) / 100
    };
  },

  /* ---------- 记账表单（记账本 / 出租屋共用） ---------- */
  entryFormHTML(ledgerId) {
    const cats = this.catsOf(ledgerId);
    const cat0 = cats[0] ? cats[0].name : '';
    const cat0subs = (this.catByName(ledgerId, cat0) || { subs: [] }).subs || [];
    const l = this.curLedger();
    return `
    <div class="card">
      <div class="card-head">
        <div>
          <div class="card-title">记一笔</div>
          <div class="card-sub">当前账本：${esc(l ? l.name : '')}</div>
        </div>
        <span class="badge badge-purple">${esc(l ? l.name : '')}</span>
      </div>
      <div class="entry-grid">
        <div class="field f-cat">
          <label>大类</label>
          <select id="en-cat">${cats.map(c => '<option value="' + esc(c.name) + '">' + esc(c.name) + '</option>').join('')}</select>
        </div>
        <div class="field f-sub">
          <label>小类</label>
          <select id="en-sub">${cat0subs.map(s => '<option value="' + esc(s) + '">' + esc(s) + '</option>').join('')}</select>
        </div>
        <div class="field f-amt">
          <label>金额（元）</label>
          <input id="en-amt" type="number" step="0.01" placeholder="0.00">
        </div>
        <div class="field f-date">
          <label>日期</label>
          <input id="en-date" type="text" class="cal-input" readonly placeholder="选择日期" value="${todayStr()}" data-date="${todayStr()}">
        </div>
        <div class="field f-note">
          <label>备注</label>
          <input id="en-note" type="text" placeholder="选填，如：和光酱的午餐">
        </div>
        <div class="f-fav">
          <label class="fav-check">
            <input type="checkbox" id="en-fav"><span class="fav-box">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5 9.5 18 20 6.5"/></svg>
            </span>心仪物品
          </label>
        </div>
        <div class="f-tags" id="en-tags-field" style="display:none">
          <label>好物标签（可多选）</label>
          <div class="tag-picker" id="en-tagpicker">${this.goodsTagPickerHTML()}</div>
        </div>
        <div class="f-star">
          <label>评分</label>
          <div class="stars" id="en-stars">
            ${[1, 2, 3, 4, 5].map(v => '<button type="button" data-v="' + v + '">★</button>').join('')}
            <button type="button" class="star-clear">清除</button>
          </div>
        </div>
        <div class="f-actions">
          <button class="btn btn-ghost" id="en-reset" type="button">清空</button>
          <button class="btn btn-primary" id="en-save" type="button">保存记账</button>
        </div>
      </div>
      <div class="tpl-row" id="en-tpls">
        <div class="tpl-label">一键记账模板</div>
        ${this.templatesHTML(ledgerId)}
      </div>
    </div>`;
  },

  templatesHTML(ledgerId) {
    const tpls = this.state.templates.filter(t => t.ledger_id === ledgerId);
    if (!tpls.length) return '<span style="font-size:12.5px;color:var(--muted)">暂无模板，可在「设置」中添加</span>';
    const order = ['日常支出板块', '爱好就是一切板块', '旅游外出板块', '其他模板'];
    const groups = {};
    tpls.forEach((t, i) => { const g = t.section || '其他模板'; (groups[g] = groups[g] || []).push({ t, i }); });
    const keys = Object.keys(groups).sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return keys.map(g => `
      <div class="tpl-section">
        <div class="tpl-label">${esc(g)}</div>
        <div class="tpl-chips">
          ${groups[g].map(({ t, i }) => '<button type="button" class="chip accent" data-tpl="' + i + '">' + tplIconHTML(t) + ' ' + esc(t.label || (t.category + ' · ' + t.sub)) + '</button>').join('')}
        </div>
      </div>`).join('');
  },

  bindEntryForm(root, ledgerId) {
    const $ = id => root.querySelector('#' + id);
    const cat = $('en-cat'), sub = $('en-sub');
    this.state.rating = 0;
    const paintStars = () => {
      root.querySelectorAll('#en-stars button[data-v]').forEach(b => {
        b.classList.toggle('on', Number(b.dataset.v) <= this.state.rating);
      });
    };
    paintStars();
    root.querySelectorAll('#en-stars button[data-v]').forEach(b => {
      b.onclick = () => {
        const v = Number(b.dataset.v);
        this.state.rating = (this.state.rating === v) ? 0 : v;
        paintStars();
      };
    });
    root.querySelector('.star-clear').onclick = () => { this.state.rating = 0; paintStars(); };

    cat.onchange = () => {
      const c = this.catByName(ledgerId, cat.value);
      sub.innerHTML = ((c && c.subs) || []).map(s => '<option value="' + esc(s) + '">' + esc(s) + '</option>').join('');
    };

    const dateInp = $('en-date');
    dateInp.onclick = () => this.openCalendar(dateInp);

    this.bindFavTags($('en-fav'), $('en-tags-field'), '#en-tagpicker');

    root.querySelectorAll('[data-tpl]').forEach(btn => {
      btn.onclick = () => {
        const t = this.state.templates.filter(x => x.ledger_id === ledgerId)[Number(btn.dataset.tpl)];
        if (!t) return;
        cat.value = t.category;
        cat.onchange();
        sub.value = t.sub;
        this.enhanceSelects(root);
        $('en-amt').focus();
        this.toast('已带出：' + t.category + ' · ' + t.sub);
      };
    });

    const reset = () => {
      $('en-amt').value = ''; $('en-note').value = ''; $('en-fav').checked = false;
      this.state.rating = 0; paintStars();
      $('en-date').value = todayStr(); $('en-date').dataset.date = todayStr();
      document.querySelectorAll('#en-tagpicker input[type=checkbox]').forEach(i => { i.checked = false; });
      $('en-tags-field').style.display = 'none';
    };
    $('en-reset').onclick = reset;

    $('en-save').onclick = () => {
      const amount = parseFloat($('en-amt').value);
      if (!amount || !isFinite(amount)) return this.toast('请输入正确金额', 'err');
      const date = $('en-date').dataset.date || todayStr();
      const fav = $('en-fav').checked;
      this.optimisticAdd({
        ledger_id: ledgerId,
        category: cat.value,
        sub: sub.value,
        amount,
        note: $('en-note').value.trim(),
        favorite: fav,
        tags: fav ? this.pickedTags('#en-tagpicker') : [],
        rating: this.state.rating,
        date,
        image: null,
        kind: this.kindOf(ledgerId, cat.value)
      });
      this.toast('已记账 ' + fmtMoney(amount), 'ok');
      reset();
    };
  },

  /* ---------- 快速记账（快捷指令 ?quick=1 唤起） ---------- */
  /* 轻点背面三下 → 快捷指令打开 线上地址/?quick=1 → 这里直接弹面板。
     只覆盖日常短记账：大类 → 小类 → 金额 → 描述/备注 → 保存，日期固定今天。 */
  quickWanted() {
    try { return new URLSearchParams(location.search).get('quick') === '1'; } catch (e) { return false; }
  },

  /* 登录且数据就绪后才弹；参数用完立刻从地址栏抹掉，刷新/回退不会重复弹。
     ?scan=支付页OCR文本 → 识别结果确认卡；?quick=1 → 手动快速记账面板 */
  maybeOpenQuick() {
    const scan = this.scanText().trim();
    let hasScan = false;
    try { hasScan = new URLSearchParams(location.search).has('scan'); } catch (e) { /* ignore */ }
    const wantQuick = this.quickWanted();
    if (!scan && !hasScan && !wantQuick) return;
    if (!Store.user || !this.state.currentLedgerId) return;
    if (document.querySelector('.modal.quick-modal')) return;
    try { history.replaceState(null, '', location.pathname + location.hash); } catch (e) { /* ignore */ }
    // 截屏没认出字（或只认出零星字符）时退回手动面板，不让用户卡在空白页
    if (scan && scan.replace(/\s/g, '').length >= 2) this.openScanEntry(scan);
    else {
      if (hasScan) this.toast('没认出屏幕上的文字，手动记一笔', 'err');
      this.openQuickEntry();
    }
  },

  /* 最近用过的「大类::小类」：按日期、创建时间倒序去重，分类已删除或小类失效的跳过 */
  recentCombos(ledgerId, limit) {
    const recs = this.recsOf(ledgerId).slice().sort((a, b) =>
      String(b.date || '').localeCompare(String(a.date || ''))
      || String(b.created_at || '').localeCompare(String(a.created_at || '')));
    const seen = new Set(), out = [];
    for (const r of recs) {
      const c = this.catByName(ledgerId, r.category);
      if (!c) continue;
      if (r.sub && !(c.subs || []).includes(r.sub)) continue;
      const key = r.category + '::' + (r.sub || '');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ category: r.category, sub: r.sub || '' });
      if (out.length >= (limit || 5)) break;
    }
    return out;
  },

  openQuickEntry() {
    const lid = this.state.currentLedgerId;
    const ledger = this.curLedger();
    const cats = this.catsOf(lid);
    if (!ledger || !cats.length) { this.toast('分类还没加载好，请稍后再试', 'err'); return; }

    const subsOf = name => ((this.catByName(lid, name) || {}).subs || []);
    const recent = this.recentCombos(lid, 5);
    // 默认落在最近用过的组合上，省一步；其余用户点一下就换
    let selCat = recent.length ? recent[0].category : cats[0].name;
    let selSub = recent.length ? recent[0].sub : (subsOf(cats[0].name)[0] || '');

    const m = this.openModal(`
      <div class="qk-head">
        <div>
          <div class="qk-title">快速记一笔</div>
          <div class="qk-sub">${esc(ledger.name)} · ${todayStr().slice(5).replace('-', ' 月 ')} 日</div>
        </div>
        <button type="button" class="icon-btn qk-close" data-close aria-label="关闭">✕</button>
      </div>
      ${recent.length ? '<div class="qk-block"><div class="qk-label">最近用过的</div><div class="qk-chips" id="qk-recent"></div></div>' : ''}
      <div class="qk-block"><div class="qk-label">大类</div><div class="qk-chips" id="qk-cats"></div></div>
      <div class="qk-block"><div class="qk-label">小类</div><div class="qk-chips" id="qk-subs"></div></div>
      <label class="qk-amt"><span>¥</span>
        <input id="qk-amt" type="number" step="0.01" inputmode="decimal" enterkeyhint="done" placeholder="0.00" autocomplete="off">
      </label>
      <div class="qk-fields">
        <input id="qk-note" type="text" placeholder="描述（选填）" autocomplete="off">
        <input id="qk-remark" type="text" placeholder="备注（选填）" autocomplete="off">
      </div>
      <button type="button" class="qk-save" id="qk-save">保存记账</button>
    `, false, 'quick-modal', 'quick-mask');

    const catsBox = m.querySelector('#qk-cats');
    const subsBox = m.querySelector('#qk-subs');
    const recentBox = m.querySelector('#qk-recent');
    const amt = m.querySelector('#qk-amt'), note = m.querySelector('#qk-note'), remark = m.querySelector('#qk-remark');

    const paintCats = () => {
      catsBox.innerHTML = cats.map(c => '<button type="button" class="qk-chip' + (c.name === selCat ? ' on' : '') + '" data-cat="' + esc(c.name) + '">' + esc(c.name) + '</button>').join('');
      catsBox.querySelectorAll('[data-cat]').forEach(b => {
        b.onclick = () => { selCat = b.dataset.cat; selSub = subsOf(selCat)[0] || ''; paintCats(); paintSubs(); amt.focus(); };
      });
    };
    const paintSubs = () => {
      const subs = subsOf(selCat);
      if (!subs.length) { subsBox.innerHTML = '<span class="qk-empty">该大类没有小类</span>'; return; }
      subsBox.innerHTML = subs.map(s => '<button type="button" class="qk-chip' + (s === selSub ? ' on' : '') + '" data-sub="' + esc(s) + '">' + esc(s) + '</button>').join('');
      subsBox.querySelectorAll('[data-sub]').forEach(b => {
        b.onclick = () => { selSub = b.dataset.sub; paintSubs(); amt.focus(); };
      });
    };
    paintCats();
    paintSubs();

    if (recentBox) {
      recentBox.innerHTML = recent.map((c, i) => '<button type="button" class="qk-chip rc" data-rc="' + i + '">' + esc(c.category) + (c.sub ? ' · ' + esc(c.sub) : '') + '</button>').join('');
      recentBox.querySelectorAll('[data-rc]').forEach(b => {
        b.onclick = () => {
          const c = recent[Number(b.dataset.rc)];
          if (!c) return;
          selCat = c.category; selSub = c.sub;
          paintCats(); paintSubs(); amt.focus();
        };
      });
    }

    // 日常一笔就记到今天，不提供日期选择；金额或描述回车直接保存
    const save = () => {
      const amount = parseFloat(amt.value);
      if (!amount || !isFinite(amount)) { this.toast('请输入正确金额', 'err'); amt.focus(); return; }
      this.optimisticAdd({
        ledger_id: lid, category: selCat, sub: selSub, amount,
        note: note.value.trim(), remark: remark.value.trim(),
        favorite: false, tags: [], rating: 0, date: todayStr(), image: null,
        kind: this.kindOf(lid, selCat)
      });
      this.closeModal();
      this.toast('已记 ' + fmtMoney(amount) + ' · ' + selCat + (selSub ? ' / ' + selSub : ''), 'ok');
    };
    m.querySelector('#qk-save').onclick = save;
    amt.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
    note.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
  },

  /* ---------- 截图识别记账（快捷指令 ?scan=OCR文本 唤起） ---------- */
  scanText() {
    try { return new URLSearchParams(location.search).get('scan') || ''; } catch (e) { return ''; }
  },

  /* 从支付页 OCR 文本里抽金额 / 日期 / 商户 / 支付方式，再按关键词给分类。
     只做启发式解析：认不出的部分留空或落到最近一次的分类，交给用户在卡片上改。 */
  parseReceipt(raw, ledgerId) {
    const text = String(raw || '').slice(0, 4000).replace(/\r/g, '');
    const lines = text.split('\n').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const flat = lines.join(' ');

    // 金额：优先 -10.00 / ¥10.00；限制位数，避免把 12 位交易单号认成金额
    let amount = 0;
    for (const re of [/-[¥￥]?\s*(\d{1,6}(?:\.\d{1,2})?)/, /[¥￥]\s*(\d{1,6}(?:\.\d{1,2})?)/, /(?:金额|实付|付款)[^\d]{0,6}(\d{1,6}(?:\.\d{1,2})?)/]) {
      const m = flat.match(re);
      if (m) { amount = parseFloat(m[1]); break; }
    }
    if (!(amount > 0 && amount < 1000000)) amount = 0;

    // 日期：2026年7月21日 / 2026-07-21；认不到就记今天
    let date = todayStr();
    const dm = flat.match(/(\d{4})\s*[-年/.]\s*(\d{1,2})\s*[-月/.]\s*(\d{1,2})/);
    if (dm) {
      const y = +dm[1], mo = +dm[2], d = +dm[3];
      if (y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        date = y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
      }
    }

    // 支付方式：零钱 / 花呗 / 银行卡 …
    const payLine = lines.find(l => /支付方式|付款方式/.test(l)) || '';
    const pay = payLine.replace(/^.*?(支付方式|付款方式)[:：\s]*/, '').trim();

    // 商户：先取金额上方那行店铺名，没有再退到「商户全称 / 收款方」字段
    const noise = /支付成功|付款成功|收款成功|当前状态|支付时间|交易单号|商户单号|订单号|收单机构|账单服务|申请电子|对订单|发起群|返回|首页/;
    const cleanName = v => v
      .replace(/^(商户全称|商户名称|收款方|收款人|商户|商品|付款给|转账给)[:：\s]*/, '')
      .replace(/^商户[_:：\s]*/, '')
      .trim();
    let note = '';
    for (const l of lines) {
      if (l.length < 2 || l.length > 24) continue;
      if (noise.test(l) || /^[¥￥\-−]/.test(l) || /\d{3,}/.test(l)) continue;
      const v = cleanName(l);
      if (v && !/^(成功|完成|已支付|支付)$/.test(v)) { note = v; break; }
    }
    if (!note) {
      const ml = lines.find(l => /(商户全称|商户名称|收款方|收款人|付款给|转账给)/.test(l));
      if (ml) note = cleanName(ml);
    }

    // 分类：大类名 + 常见商户关键词打分，小类优先命中文本里的名字
    const cats = this.catsOf(ledgerId);
    const kindWord = /退款|收入|到账|收款/.test(flat) ? 'income' : 'expense';
    const SYN = {
      '饮食': ['餐', '饭', '食', '外卖', '咖啡', '奶茶', '炸', '烧烤', '火锅', '面', '粉', '小吃', '早餐', '甜', '零食', '饮料', '茶', '饼', '肉', '星巴克', '瑞幸', '喜茶', '蜜雪', '麦当劳', '肯德基', '华莱士', '塔斯汀', '海底捞'],
      '日常': ['超市', '便利店', '日用', '淘宝', '天猫', '京东', '拼多多', '山姆', '盒马', '永辉', '罗森', '全家', '名创', '百货', '网购', '商城'],
      '养车': ['加油', '充电', '停车', '洗车', '保养', '滴滴', '打车', '地铁', '公交', '高铁', '航空', '机票', '交通', '出租车'],
      '健康': ['医院', '药', '诊所', '体检', '健身', '按摩', '美容', '理发', '牙'],
      '兴趣': ['数码', '电脑', '手机', '游戏', '文具', '潮玩', '手办', '谷子'],
      '娱乐': ['电影', '演出', '演唱会', '景区', '门票', '酒店', '旅游', '度假', '猫眼', '大麦', '携程', '去哪儿'],
      '光酱': ['猫', '狗', '宠物', '猫粮', '猫砂'],
      '固定': ['房租', '物业', '水费', '电费', '燃气', '话费', '宽带', '保险', '房贷'],
      '收入': ['工资', '收入', '报销', '退款', '转入', '到账', '红包', '利息']
    };
    const pool = cats.filter(c => (c.kind || 'expense') === kindWord);
    const candidates = pool.length ? pool : cats;
    let best = null, bestScore = 0;
    candidates.forEach(c => {
      const hints = Object.keys(SYN)
        .filter(k => c.name.indexOf(k) >= 0)
        .reduce((a, k) => a.concat(SYN[k]), []);
      let s = 0;
      if (note && note.indexOf(c.name) >= 0) s += 3;
      if (flat.indexOf(c.name) >= 0) s += 2;
      hints.forEach(k => { if (flat.indexOf(k) >= 0) s += 1; });
      if (s > bestScore) { bestScore = s; best = c; }
    });
    const recent = this.recentCombos(ledgerId, 1)[0];
    if (!best) best = (recent && cats.find(c => c.name === recent.category)) || candidates[0] || cats[0];

    let sub = '';
    const subs = (best && best.subs) || [];
    if (subs.length) {
      sub = subs.find(s => flat.indexOf(s) >= 0) || '';
      if (!sub) {
        sub = /外卖/.test(flat) && subs.indexOf('外卖') >= 0
          ? '外卖'
          : (['外出就餐', '其他', '杂项'].find(s => subs.indexOf(s) >= 0) || subs[0]);
      }
    }
    return { amount, date, note, remark: pay, category: best ? best.name : '', sub, confidence: bestScore > 0 };
  },

  openScanEntry(raw) {
    const lid = this.state.currentLedgerId;
    const ledger = this.curLedger();
    const cats = this.catsOf(lid);
    if (!ledger || !cats.length) { this.toast('分类还没加载好，请稍后再试', 'err'); return; }
    const r = this.parseReceipt(raw, lid);
    let cat = r.category, sub = r.sub;

    const m = this.openModal(`
      <div class="qk-head">
        <div>
          <div class="qk-title">确认这笔账</div>
          <div class="qk-sub">${r.confidence ? '已自动识别分类' : '没认出商户，分类请确认'} · ${esc(ledger.name)}</div>
        </div>
        <button type="button" class="icon-btn qk-close" data-close aria-label="关闭">✕</button>
      </div>
      <div class="sc-rows">
        <button type="button" class="sc-row" id="sc-cat">
          <span class="sc-k">分类</span><span class="sc-v" id="sc-cat-v"></span>
        </button>
        <label class="sc-row"><span class="sc-k">金额</span><span class="sc-v sc-money">¥<input id="sc-amt" type="number" step="0.01" inputmode="decimal" placeholder="0.00"></span></label>
        <label class="sc-row"><span class="sc-k">日期</span><span class="sc-v"><input id="sc-date" class="cal-input sc-inline" type="text" readonly data-date="${r.date}" value="${r.date}"></span></label>
        <label class="sc-row"><span class="sc-k">描述</span><span class="sc-v"><input id="sc-note" type="text" placeholder="商户 / 用途"></span></label>
        <label class="sc-row"><span class="sc-k">备注</span><span class="sc-v"><input id="sc-remark" type="text" placeholder="选填"></span></label>
      </div>
      <p class="sc-tip">识别有偏差，直接点上面任意一行就能改</p>
      <div class="sc-acts">
        <button type="button" class="sc-no" id="sc-cancel">错误 不记了</button>
        <button type="button" class="sc-yes" id="sc-save">计入账单</button>
      </div>
      <button type="button" class="sc-manual" id="sc-manual">识别不对？改用手动记一笔</button>
    `, false, 'quick-modal scan-modal', 'quick-mask');

    const amt = m.querySelector('#sc-amt'), note = m.querySelector('#sc-note'), remark = m.querySelector('#sc-remark');
    if (r.amount) amt.value = r.amount.toFixed(2);
    note.value = r.note || '';
    remark.value = r.remark || '';

    const paintCat = () => {
      const kind = this.kindOf(lid, cat);
      m.querySelector('#sc-cat-v').innerHTML = (kind === 'income' ? '收入' : '支出') +
        '【' + esc(cat) + (sub ? ' · ' + esc(sub) : '') + '】<i>›</i>';
    };
    paintCat();

    m.querySelector('#sc-cat').onclick = async () => {
      const picked = await this.pickCategoryDialog(lid, cat, sub);
      if (!picked) return;
      cat = picked.category; sub = picked.sub;
      paintCat();
    };
    const dateInp = m.querySelector('#sc-date');
    dateInp.onclick = () => this.openCalendar(dateInp);
    m.querySelector('#sc-cancel').onclick = () => this.closeModal();
    m.querySelector('#sc-manual').onclick = () => { this.closeModal(); this.openQuickEntry(); };
    if (!r.amount) setTimeout(() => { try { amt.focus(); } catch (e) { /* ignore */ } }, 80);

    const save = () => {
      const amount = parseFloat(amt.value);
      if (!amount || !isFinite(amount)) { this.toast('请输入正确金额', 'err'); amt.focus(); return; }
      this.optimisticAdd({
        ledger_id: lid, category: cat, sub, amount,
        note: note.value.trim(), remark: remark.value.trim(),
        favorite: false, tags: [], rating: 0,
        date: dateInp.dataset.date || todayStr(), image: null,
        kind: this.kindOf(lid, cat)
      });
      this.closeModal();
      this.toast('已记 ' + fmtMoney(amount) + ' · ' + cat + (sub ? ' / ' + sub : ''), 'ok');
    };
    m.querySelector('#sc-save').onclick = save;
    amt.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
    note.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
  },

  /* 分类选择弹窗：返回 Promise<{category, sub}|null>，取消为 null */
  pickCategoryDialog(ledgerId, catName, subName) {
    return new Promise(resolve => {
      const cats = this.catsOf(ledgerId);
      if (!cats.length) { resolve(null); return; }
      let cat = catName || cats[0].name;
      let sub = subName || '';
      const subsOf = n => ((this.catByName(ledgerId, n) || {}).subs || []);
      const m = this.openModal(`
        <div class="modal-title">选择分类<button class="icon-btn" type="button" data-close>✕</button></div>
        <div class="qk-block"><div class="qk-label">大类</div><div class="qk-chips" id="pc-cats"></div></div>
        <div class="qk-block"><div class="qk-label">小类</div><div class="qk-chips" id="pc-subs"></div></div>
        <div class="modal-acts">
          <button class="btn btn-ghost" type="button" data-close>取消</button>
          <button class="btn btn-primary" type="button" id="pc-ok">确定</button>
        </div>
      `, false, 'quick-modal picker-modal', 'quick-mask');

      const done = v => { this.closeModal(); resolve(v); };
      m.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => done(null); });
      const catsBox = m.querySelector('#pc-cats'), subsBox = m.querySelector('#pc-subs');
      const paintCats = () => {
        catsBox.innerHTML = cats.map(c => '<button type="button" class="qk-chip' + (c.name === cat ? ' on' : '') + '" data-cat="' + esc(c.name) + '">' + esc(c.name) + '</button>').join('');
        catsBox.querySelectorAll('[data-cat]').forEach(b => {
          b.onclick = () => { cat = b.dataset.cat; sub = subsOf(cat)[0] || ''; paintCats(); paintSubs(); };
        });
      };
      const paintSubs = () => {
        const subs = subsOf(cat);
        if (!subs.length) { subsBox.innerHTML = '<span class="qk-empty">该大类没有小类</span>'; return; }
        subsBox.innerHTML = subs.map(s => '<button type="button" class="qk-chip' + (s === sub ? ' on' : '') + '" data-sub="' + esc(s) + '">' + esc(s) + '</button>').join('');
        subsBox.querySelectorAll('[data-sub]').forEach(b => { b.onclick = () => { sub = b.dataset.sub; paintSubs(); }; });
      };
      paintCats(); paintSubs();
      m.querySelector('#pc-ok').onclick = () => done({ category: cat, sub });
    });
  },

  /* ---------- 记录列表 ---------- */
  recordsListHTML(ledgerId, month, onlyRental, scope) {
    const sc = scope || 'month';
    const curYear = String(new Date().getFullYear());
    const recs = this.recsOf(ledgerId)
      .filter(r => (onlyRental ? r.rental : true)
        && (sc === 'all' ? true
          : sc === 'year' ? String(r.date || '').slice(0, 4) === curYear
          : monthOf(r.date) === month))
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (a.created_at < b.created_at ? 1 : -1)));
    if (!recs.length) return '<div class="empty"><p>' + (onlyRental ? (sc === 'month' ? '本月还没有出租屋支出' : sc === 'year' ? '本年还没有出租屋支出' : '还没有出租屋支出') : '本月还没有记录，记一笔吧') + '</p></div>';
    const days = {};
    recs.forEach(r => { (days[r.date] = days[r.date] || []).push(r); });
    return Object.keys(days).sort().reverse().map(d => {
      const dayExp = days[d].reduce((s, r) => s + ((r.kind || this.kindOf(ledgerId, r.category)) === 'expense' ? Number(r.amount) || 0 : 0), 0);
      const dayInc = days[d].reduce((s, r) => s + ((r.kind || this.kindOf(ledgerId, r.category)) === 'income' ? Number(r.amount) || 0 : 0), 0);
      return `
      <div class="rec-day">
        <div class="rec-day-head"><span>${d.slice(5).replace('-', ' 月 ')} 日</span><span>${dayInc ? '收入 ' + fmtMoney(dayInc, { plain: true }) + ' · ' : ''}支出 ${fmtMoney(dayExp, { plain: true })}</span></div>
        ${days[d].map(r => this.recItemHTML(r, ledgerId, !!onlyRental)).join('')}
      </div>`;
    }).join('');
  },

  recItemHTML(r, ledgerId, hideRentalBadge) {
    const kind = r.kind || this.kindOf(ledgerId, r.category);
    const inc = kind === 'income';
    const rm = (r.category === RENTAL_CAT && RENTAL_META[r.sub]) ? RENTAL_META[r.sub] : null;
    return `
    <div class="rec-item${r.rental ? ' is-rental' : ''}${r.list_id ? ' is-list' : ''}" data-rid="${r.id}">
      <div class="rec-icon ${inc ? 'inc' : ''}"${rm ? ' style="background:' + rm.color + '1F;color:' + rm.color + '"' : ''}>${inc ? '收' : (rm ? rm.emoji : esc((r.category || '?').slice(0, 1)))}</div>
      <div class="rec-main">
        <div class="rec-title">${esc(r.category)}
          ${this.ratingStars(r)}
          ${r.list_id ? '<span class="badge badge-list" title="清单：' + esc(r.list_title || '') + '">🧾 ' + esc(r.list_title || '清单') + '</span>' : ''}
          ${r.rental && !hideRentalBadge ? '<span class="badge badge-green" title="归入出租屋">🏠 出租屋</span>' : ''}
          ${r.favorite ? '<span class="badge badge-green">心仪</span>' : ''}</div>
        ${(r.sub || r.note) ? '<div class="rec-note">' + esc(r.sub || '') + (r.sub && r.note ? ' · ' : '') + esc(r.note || '') + '</div>' : ''}
      </div>
      <div class="rec-side">
        <div class="rec-amount ${inc ? 'income' : ''}">${inc ? '+' : '-'}${fmtMoney(r.amount)}</div>
      </div>
      <div class="rec-acts">
        <button data-act="edit" title="编辑">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
        </button>
        <button data-act="del" title="删除">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/></svg>
        </button>
      </div>
    </div>`;
  },

  bindRecordsList(root, ledgerId) {
    root.querySelectorAll('.rec-item').forEach(item => {
      const rid = item.dataset.rid;
      item.querySelector('[data-act="edit"]').onclick = () => this.openRecordEditor(rid, ledgerId);
      // 点卡片任意位置也能打开编辑（删除按钮单独处理）
      item.onclick = e => {
        if (e.target.closest('[data-act]')) return;
        this.openRecordEditor(rid, ledgerId);
      };
      item.querySelector('[data-act="del"]').onclick = async () => {
        const ok = await this.confirmDialog('删除记录', '删除后无法恢复，确定删除这条记录吗？');
        if (!ok) return;
        this.optimisticRemove(rid);
        this.toast('已删除');
      };
    });
  },

  monthSwitcherHTML(key, month) {
    const [y, m] = month.split('-').map(Number);
    const prev = new Date(y, m - 2, 1), next = new Date(y, m, 1);
    const f = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    return `
    <div style="display:flex;align-items:center;gap:8px">
      <button class="btn btn-ghost btn-sm" data-nav="prev">‹ 上月</button>
      <b style="font-size:13.5px;min-width:76px;text-align:center">${y} 年 ${m} 月</b>
      <button class="btn btn-ghost btn-sm" data-nav="next">下月 ›</button>
      <input type="text" class="cal-input" readonly value="${month}" data-month="${month}" data-cal-mode="month" data-jump placeholder="跳转月份" style="width:112px;height:32px;border:1px solid var(--line);border-radius:9px;padding:0 8px;background:#fff;font-size:12.5px;color:var(--text)">
    </div>`;
  },

  bindMonthSwitcher(root, key, rerender) {
    const month = this.state[key];
    const [y, m] = month.split('-').map(Number);
    root.querySelectorAll('[data-nav]').forEach(b => {
      b.onclick = () => {
        // 上月=monthIndex-1，下月=monthIndex+1（new Date 的月份从 0 起，m-1 即本月）
        const d = new Date(y, m - 1 + (b.dataset.nav === 'next' ? 1 : -1), 1);
        this.state[key] = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
        rerender();
      };
    });
    const jump = root.querySelector('[data-jump]');
    if (jump) {
      jump.onclick = () => this.openCalendar(jump, 'month');
      jump.onchange = () => { this.state[key] = jump.value; rerender(); };
    }
  },

  /* ---------- 视图：记账本 ---------- */
  renderLedger() {
    return this.renderLedgerHome();
  },

  /* ---------- 视图：主页（灰金版） ---------- */
  hpIcon(name) {
    const n = String(name || '');
    const box = inner => '<svg class="hp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
    if (/餐|食|饮|咖啡|奶茶|吃/.test(n)) return box('<path d="M7 3.5v6.4a2.3 2.3 0 0 1-2.3 2.3h-.2A2.3 2.3 0 0 1 2.2 9.9V3.5"/><path d="M4.6 3.5v17"/><path d="M17.5 3.5c-1.9 1.5-3 4-3 6.9 0 1.9 1.2 3.1 3 3.1s3-1.2 3-3.1c0-2.9-1.1-5.4-3-6.9Z"/><path d="M17.5 13.5v7"/>');
    if (/交通|车|通勤|地铁|公交/.test(n)) return box('<rect x="4.5" y="3.5" width="15" height="13.5" rx="3"/><path d="M4.5 11h15"/><circle cx="8" cy="19" r="1.6"/><circle cx="16" cy="19" r="1.6"/><path d="M7.5 6.5h9"/>');
    if (/购物|日用|买|逛/.test(n)) return box('<path d="M5.2 7.5h13.6l1.2 12.2a1.3 1.3 0 0 1-1.3 1.4H5.3A1.3 1.3 0 0 1 4 19.7L5.2 7.5Z"/><path d="M8.7 9.5V6.2a3.3 3.3 0 0 1 6.6 0v3.3"/>');
    if (/房|住|家|物业|租/.test(n)) return box('<path d="M3.5 10.6 12 3.5l8.5 7.1"/><path d="M5.5 9.8V20a.8.8 0 0 0 .8.8h11.4a.8.8 0 0 0 .8-.8V9.8"/><path d="M9.7 20.8v-5.5h4.6v5.5"/>');
    if (/娱乐|兴趣|玩|电影|旅/.test(n)) return box('<path d="M20.4 8.7a5.2 5.2 0 0 0-8.8-2.3l-.4.5-.4-.5a5.2 5.2 0 0 0-8.8 5.9l8 8.5a1.7 1.7 0 0 0 2.5 0l8-8.6a5.2 5.2 0 0 0-.1-3.5Z"/>');
    return box('<path d="M12.6 3.5H20v7.4l-8.4 8.4a1.8 1.8 0 0 1-2.5 0l-5-5a1.8 1.8 0 0 1 0-2.5l8.5-8.3Z"/><circle cx="16.4" cy="7.2" r="1.2"/>');
  },
  renderHomePage() {
    const el = document.getElementById('view-home');
    if (!el) return;
    const lid = this.state.currentLedgerId;
    if (!lid) {
      // 首屏骨架：数据还在路上时不再是一片空白
      if (this.state.loading && !this._loadFailed) {
        el.innerHTML = `
        <div class="hp hp-skeleton">
          <div class="hp-head">
            <div><div class="hp-sk hp-sk-sm"></div><div class="hp-sk hp-sk-title"></div><div class="hp-sk hp-sk-sm" style="width:180px"></div></div>
          </div>
          <div class="hp-kpis">
            ${'<div class="hp-sk-card"><div class="hp-sk hp-sk-sm"></div><div class="hp-sk hp-sk-num"></div><div class="hp-sk hp-sk-sm" style="width:56%"></div></div>'.repeat(3)}
          </div>
          <div class="hp-cols">
            <div class="hp-main">
              ${'<div class="hp-sk-card" style="height:190px"></div>'.repeat(3)}
            </div>
            <aside class="hp-side">
              <div class="hp-sk-card" style="height:300px"></div>
              <div class="hp-sk-card" style="height:160px"></div>
            </aside>
          </div>
        </div>`;
      } else {
        const msg = (this._loadError && (this._loadError.message || this._loadError.code)) || '云端数据没有返回';
        el.innerHTML = `
        <div class="hp hp-loadfail">
          <div class="hp-loadfail-ico">!</div>
          <b>主页没能加载出来</b>
          <p>${esc(msg)}</p>
          <button type="button" class="hp-btn-primary" id="hp-retry">重新加载</button>
        </div>`;
        const btn = el.querySelector('#hp-retry');
        if (btn) btn.onclick = () => {
          this._loadFailed = false;
          this._loadError = null;
          this.state.loading = true;
          this.renderHomePage();
          this.loadData().catch(() => {});
        };
      }
      return;
    }

    const now = new Date();
    const today = todayStr();
    const month = thisMonth();
    const week = '日一二三四五六'[now.getDay()];
    const dateText = now.getFullYear() + ' 年 ' + (now.getMonth() + 1) + ' 月 ' + now.getDate() + ' 日 · 周' + week;
    const hour = now.getHours();
    const greet = hour < 6 ? '夜深了' : hour < 11 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
    const email = (Store.user && Store.user.email) || '';
    const who = email ? email.split('@')[0].slice(0, 12) : '朋友';

    const s = this.monthSummary(lid, month);
    const pd = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevMonth = pd.getFullYear() + '-' + String(pd.getMonth() + 1).padStart(2, '0');
    const pv = this.monthSummary(lid, prevMonth);
    const year = String(now.getFullYear());
    const daysLeftMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate();
    const daysLeftYear = Math.max(0, Math.ceil((new Date(now.getFullYear() + 1, 0, 1) - now) / 86400000));

    if (!this._hpBudgetScope) {
      try { this._hpBudgetScope = localStorage.getItem('fin_home_budget_scope') === 'year' ? 'year' : 'month'; }
      catch (e) { this._hpBudgetScope = 'month'; }
    }
    if (this._hpBudgetScope !== 'year') this._hpBudgetScope = 'month';
    const isYear = this._hpBudgetScope === 'year';
    const scopeWord = isYear ? '年度' : '本月';
    const daysLeft = isYear ? daysLeftYear : daysLeftMonth;

    /* 月度预算：预算设置 → 关注类目月度规划，只累计已设预算类目的本月支出 */
    const budgets = this.state.budgets.filter(b => b.ledger_id === lid && !isBudgetMeta(b) && Number(b.amount) > 0);
    const monthLimit = budgets.reduce((sum, b) => sum + (Number(b.amount) || 0), 0);
    const monthUsed = budgets.reduce((sum, b) => sum + this.monthUsed(lid, b.category, b.sub, month), 0);

    /* 年度预算：预算设置 → 年度总控（budgets 里 category=__annual__ 的那一行） */
    const annualRow = this.state.budgets.find(b => b.ledger_id === lid
      && b.category === BUDGET_ANNUAL && String(b.sub) === year);
    const yearLimit = annualRow ? (Number(annualRow.amount) || 0) : 0;
    const yearRecs = this.recsOf(lid).filter(r => yearOf(r.date) === year
      && (r.kind || this.kindOf(lid, r.category)) !== 'income');
    const yearUsed = yearRecs.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

    const budgetLimit = isYear ? yearLimit : monthLimit;
    const budgetUsed = isYear ? yearUsed : monthUsed;
    const hasBudget = budgetLimit > 0;
    const usedPct = hasBudget ? Math.min(100, Math.round(budgetUsed / budgetLimit * 100)) : 0;
    const remainRaw = hasBudget ? budgetLimit - budgetUsed : 0;
    const remain = Math.max(0, remainRaw);
    const overBudget = hasBudget && remainRaw < 0;
    const ringPct = hasBudget ? usedPct : (!isYear && s.income > 0 ? Math.min(100, Math.round(s.expense / s.income * 100)) : 0);
    const ringCenter = hasBudget || (!isYear && s.income > 0) ? ringPct + '%' : '—';
    const ringCap = hasBudget ? 'USED' : (!isYear && s.income > 0 ? 'OF INCOME' : 'NO BUDGET');
    const circ = 2 * Math.PI * 58;
    const dash = (ringPct / 100 * circ).toFixed(1);

    const deltaHTML = (cur, prev, downIsGood) => {
      if (!prev) return '<span class="hp-kpi-sub">较上月 —</span>';
      const p = (cur - prev) / prev * 100;
      const up = p >= 0;
      const tone = downIsGood ? (up ? 'ochre' : 'sage') : (up ? 'sage' : 'ochre');
      return '<span class="hp-delta ' + tone + '">' + (up ? '↑' : '↓') + ' ' + Math.abs(p).toFixed(1) + '%</span><span class="hp-kpi-sub">较上月</span>';
    };

    /* 预算条：本月看各类目预算进度；年度看全年支出前 3 类目 */
    let barRows = [];
    if (isYear) {
      const map = {};
      yearRecs.forEach(r => { map[r.category] = (map[r.category] || 0) + (Number(r.amount) || 0); });
      const top = Object.keys(map).map(k => ({ name: k, used: map[k] })).sort((a, b) => b.used - a.used).slice(0, 3);
      const max = (top[0] && top[0].used) || 1;
      barRows = top.map(r => ({ name: r.name, used: r.used, limit: 0, width: Math.max(4, Math.round(r.used / max * 100)) }));
    } else {
      barRows = budgets.map(b => {
        const used = this.monthUsed(lid, b.category, b.sub, month);
        return { name: b.sub || b.category, used, limit: Number(b.amount) || 0 };
      }).filter(r => r.limit > 0).sort((a, b) => (b.used / b.limit) - (a.used / a.limit)).slice(0, 3);
      if (!barRows.length) {
        const map = {};
        this.recsOf(lid).filter(r => monthOf(r.date) === month && (r.kind || this.kindOf(lid, r.category)) !== 'income').forEach(r => {
          map[r.category] = (map[r.category] || 0) + (Number(r.amount) || 0);
        });
        const top = Object.keys(map).map(k => ({ name: k, used: map[k] })).sort((a, b) => b.used - a.used).slice(0, 3);
        const max = (top[0] && top[0].used) || 1;
        barRows = top.map(r => ({ name: r.name, used: r.used, limit: 0, width: Math.max(4, Math.round(r.used / max * 100)) }));
      }
    }
    const barsHTML = barRows.length ? barRows.map(r => {
      const pct = r.limit > 0 ? Math.round(r.used / r.limit * 100) : (r.width || 0);
      const cls = r.limit > 0 ? (pct > 100 ? ' over' : pct >= 80 ? ' warn' : '') : '';
      const right = r.limit > 0 ? fmtMoney(r.used) + ' / ' + fmtMoney(r.limit) : fmtMoney(r.used);
      return '<div class="hp-bar"><div class="hp-bar-top"><span>' + esc(r.name) + '</span><b>' + right + '</b></div><div class="hp-track"><i class="' + cls.trim() + '" style="width:' + Math.min(100, pct) + '%"></i></div></div>';
    }).join('') : '<p class="hp-empty-line">' + (isYear ? '本年度还没有支出记录' : '本月还没有支出记录') + '</p>';

    /* 快捷分类：默认同时展示大类和小类，点大类切换小类 */
    const cats = this.catsOf(lid).filter(c => c.kind !== 'income');
    const selCat = (this._hpCat && cats.some(c => c.name === this._hpCat)) ? this._hpCat : ((cats[0] && cats[0].name) || '');
    this._hpCat = selCat;
    const selCatObj = cats.find(c => c.name === selCat);
    const selSubs = (selCatObj && selCatObj.subs) || [];
    const selSub = (this._hpSub && selSubs.includes(this._hpSub)) ? this._hpSub : (selSubs[0] || '');
    this._hpSub = selSub;
    const catChips = c => '<button type="button" class="hp-cat' + (c.name === selCat ? ' on' : '') + '" data-hpcat="' + esc(c.name) + '">' + this.hpIcon(c.name) + '<span>' + esc(c.name) + '</span></button>';
    const majorHTML = cats.map(catChips).join('');
    const subChips = subs => subs.map(s => '<button type="button" class="hp-sub' + (s === selSub ? ' on' : '') + '" data-hpsub="' + esc(s) + '">' + iconSVG(iconKeyForSub(s, selCat), 'hp-ico') + '<span>' + esc(s) + '</span></button>').join('');
    const subsHTML = selSubs.length ? subChips(selSubs) : '<span class="hp-empty-line">该分类暂无小类</span>';

    /* 最近记录 */
    const recs = this.recsOf(lid).slice().sort((a, b) => a.date === b.date ? String(b.created_at || '').localeCompare(String(a.created_at || '')) : (a.date < b.date ? 1 : -1)).slice(0, 5);
    const recsHTML = recs.length ? recs.map(r => {
      const inc = (r.kind || this.kindOf(lid, r.category)) === 'income';
      const meta = [r.sub, r.note].filter(Boolean).join(' · ') || (inc ? '收入' : '支出');
      return '<div class="hp-rec" data-rec-id="' + esc(r.id || '') + '" data-hp-go="#/ledger">' +
        '<span class="hp-rec-ico ' + (inc ? 'sage' : '') + '">' + (inc ? '<svg class="hp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.6A2.6 2.6 0 0 1 6.1 6H18a2.5 2.5 0 0 1 2.5 2.5v8A2.5 2.5 0 0 1 18 19H6.1a2.6 2.6 0 0 1-2.6-2.6v-7.8Z"/><path d="M3.5 9h17"/><path d="M16.6 13.2h1.6"/></svg>' : iconSVG(iconKeyForSub(r.sub, r.category), 'hp-ico')) + '</span>' +
        '<div class="hp-rec-main"><b>' + esc(r.category) + '</b><span>' + esc(meta) + '</span></div>' +
        '<div class="hp-rec-amt' + (inc ? ' in' : '') + '">' + (inc ? '+' : '−') + fmtMoney(r.amount, { plain: true }) + '</div>' +
        '</div>';
    }).join('') : '<p class="hp-empty-line">还没有记录，记下第一笔吧</p>';

    /* 待办账单 */
    const bills = (this.state.bills || []).map(b => {
      if (!billDueThisMonth(b, today)) return null;
      const due = billOccurrenceInMonth(b, month);
      return due ? { b, due } : null;
    }).filter(Boolean).sort((a, b) => a.due.localeCompare(b.due)).slice(0, 3);
    const billsHTML = bills.length ? bills.map(({ b, due }) => {
      const diff = Math.round((new Date(due + 'T00:00:00') - new Date(today + 'T00:00:00')) / 86400000);
      const tone = diff < 0 ? 'over' : diff <= 3 ? 'soon' : '';
      const when = diff < 0 ? '已逾期 ' + (-diff) + ' 天' : diff === 0 ? '今天到期' : diff + ' 天后';
      const nm = b.name || b.sub || b.cat || '待办账单';
      return '<div class="hp-bill" data-hp-go="#/bills">' +
        '<span class="hp-bill-check"></span>' +
        '<div class="hp-bill-main"><b>' + esc(nm) + '</b><span>' + esc(due.slice(5).replace('-', ' / ')) + ' · ' + (b.payment_method === 'auto' ? '自动付' : '手动付') + '</span></div>' +
        '<div class="hp-bill-right"><b>' + fmtMoney(b.preset_amount || 0, { plain: true }) + '</b><em class="' + tone + '">' + when + '</em></div>' +
        '</div>';
    }).join('') : '<p class="hp-empty-line">本月没有待付账单</p>';

    /* 近 7 日支出 */
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
      const sum = this.recsOf(lid).filter(r => r.date === key && (r.kind || this.kindOf(lid, r.category)) !== 'income').reduce((n, r) => n + (Number(r.amount) || 0), 0);
      days.push({ label: '日一二三四五六'[dt.getDay()], value: sum, today: i === 0 });
    }
    const weekMax = Math.max(...days.map(d => d.value), 1);
    const weekTotal = days.reduce((n, d) => n + d.value, 0);
    const weekHTML = days.map(d =>
      '<div class="hp-bar-col' + (d.today ? ' today' : '') + '"><i style="height:' + Math.max(4, Math.round(Math.sqrt(d.value / weekMax) * 100)) + '%"></i><span>' + d.label + '</span></div>'
    ).join('');

    el.innerHTML = `
    <div class="hp">
      <header class="hp-head">
        <div class="hp-head-main">
          <p class="hp-eyebrow">${esc(dateText)}</p>
          <h1>${greet}，<em>${esc(who)}</em></h1>
          <p class="hp-sub">今天也有认真记录生活。</p>
        </div>
        <div class="hp-head-mark" aria-hidden="true">
          <i class="hp-mark-dot"></i><span>GRAY GOLD · 灰金</span>
        </div>
      </header>

      <div class="hp-kpis">
        <div class="hp-kpi">
          <div class="hp-kpi-top"><span>本月支出</span><span class="hp-kpi-ico"><svg class="hp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4.5L8 6l2-1.5L12 6l2-1.5L16 6l3-1.5V21l-3-1.5-2 1.5-2-1.5L8 21l-3-1.5L5 21Z"/><path d="M8.5 9h7M8.5 13h7M8.5 17h4"/></svg></span></div>
          <div class="hp-kpi-value"><small>¥</small>${fmtMoney(s.expense, { plain: true })}</div>
          <div class="hp-kpi-foot">${deltaHTML(s.expense, pv.expense, true)}</div>
        </div>
        <div class="hp-kpi">
          <div class="hp-kpi-top"><span>本月收入</span><span class="hp-kpi-ico sage"><svg class="hp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.6A2.6 2.6 0 0 1 6.1 6H18a2.5 2.5 0 0 1 2.5 2.5v8A2.5 2.5 0 0 1 18 19H6.1a2.6 2.6 0 0 1-2.6-2.6v-7.8Z"/><path d="M3.5 9h17"/><path d="M16.6 13.2h1.6"/></svg></span></div>
          <div class="hp-kpi-value"><small>¥</small>${fmtMoney(s.income, { plain: true })}</div>
          <div class="hp-kpi-foot">${deltaHTML(s.income, pv.income, false)}</div>
        </div>
        <div class="hp-kpi accent" title="${isYear ? '来自「预算设置 → 年度总控」：本年度总预算' : '来自「预算设置 → 关注类目月度规划」：已设预算类目的本月预算合计'}">
          <div class="hp-kpi-top"><span>${scopeWord}预算剩余</span><span class="hp-kpi-ico"><svg class="hp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5H12V3.5Z"/><path d="M12 3.5V12h8.5A8.5 8.5 0 0 0 12 3.5Z"/></svg></span></div>
          <div class="hp-kpi-value">${hasBudget ? '<small>¥</small>' + fmtMoney(remain, { plain: true }) : '—'}</div>
          <div class="hp-kpi-foot"><span class="hp-kpi-sub">${hasBudget ? (overBudget ? '已超支 ' + fmtMoney(-remainRaw) + ' · 还剩 ' + daysLeft + ' 天' : '已用 ' + usedPct + '% · 还剩 ' + daysLeft + ' 天') : '尚未设置' + scopeWord + '预算'}</span></div>
        </div>
      </div>

      <div class="hp-cols">
        <div class="hp-main">
          <section class="hp-card hp-quick">
            <div class="hp-card-head"><h2>记一笔</h2><span class="hp-badge sage"><i></i>云端账本</span></div>
            <div class="hp-card-body">
              <div class="hp-amount"><em>¥</em><input id="hp-amount" type="number" inputmode="decimal" min="0" step="0.01" placeholder="0.00" aria-label="金额"></div>
              <div class="hp-cats">${majorHTML || '<span class="hp-empty-line">还没有支出分类</span>'}</div>
              <div class="hp-cats hp-cats-sub" id="hp-subs">${subsHTML}</div>
              <input id="hp-note" class="hp-input" type="text" maxlength="60" placeholder="写点什么…（可选）" autocomplete="off">
              <div class="hp-quick-actions">
                <button type="button" class="hp-btn-primary" id="hp-save">+ 记一笔</button>
                <button type="button" class="hp-btn-ghost" id="hp-more">详细记账</button>
              </div>
            </div>
          </section>

          <section class="hp-card">
            <div class="hp-card-head"><h2>最近记录</h2><span class="hp-badge plain">最近 ${recs.length} 笔</span><button type="button" class="hp-link" data-hp-go="#/ledger">全部 →</button></div>
            <div class="hp-card-body hp-recs">${recsHTML}</div>
          </section>

          <section class="hp-card hp-week">
            <div class="hp-card-head"><h2>近 7 日</h2><span class="hp-badge plain">日均 ${fmtMoney(weekTotal / 7, { plain: true })}</span></div>
            <div class="hp-card-body">
              <div class="hp-bars">${weekHTML}</div>
            </div>
          </section>
        </div>

        <aside class="hp-side">
          <section class="hp-card hp-budget">
            <div class="hp-card-head">
              <h2>${scopeWord}预算</h2>
              <div class="hp-seg" role="group" aria-label="预算范围">
                <button type="button" data-hp-budget="month" class="${isYear ? '' : 'on'}">本月</button>
                <button type="button" data-hp-budget="year" class="${isYear ? 'on' : ''}">年度</button>
              </div>
            </div>
            <div class="hp-card-body">
              <div class="hp-ring">
                <svg viewBox="0 0 140 140" aria-hidden="true">
                  <circle cx="70" cy="70" r="58" class="hp-ring-track"/>
                  <circle cx="70" cy="70" r="58" class="hp-ring-fill" stroke-dasharray="${dash} ${circ.toFixed(1)}"/>
                  <text x="70" y="79" text-anchor="middle" class="hp-ring-num">${ringCenter}</text>
                  <text x="70" y="93" text-anchor="middle" class="hp-ring-cap">${ringCap}</text>
                </svg>
              </div>
              <div class="hp-ring-legend">
                ${hasBudget
                  ? '<span><i class="gold"></i>已用 ' + fmtMoney(budgetUsed) + '</span><span><i></i>剩余 ' + fmtMoney(remain) + '</span>'
                  : (isYear
                    ? '<span><i></i>年度预算未设置</span>'
                    : '<span><i class="gold"></i>本月支出 ' + fmtMoney(s.expense) + '</span><span><i></i>本月结余 ' + fmtMoney(s.balance) + '</span>')}
              </div>
              <div class="hp-bars-list">${barsHTML}</div>
              <p class="hp-budget-note">${isYear ? '年度口径 · 预算设置里的年度总控' : '本月口径 · 预算设置里的关注类目合计'}</p>
            </div>
          </section>

          <section class="hp-card hp-bills">
            <div class="hp-card-head"><h2>待办账单</h2><span class="hp-badge ${bills.length ? 'coral' : 'plain'}">${bills.length ? bills.length + ' 笔待付' : '已清'}</span></div>
            <div class="hp-card-body hp-bill-list">${billsHTML}</div>
          </section>
        </aside>
      </div>
    </div>`;

    /* 交互 */
    el.querySelectorAll('[data-hp-budget]').forEach(b => {
      b.onclick = () => {
        this._hpBudgetScope = b.dataset.hpBudget === 'year' ? 'year' : 'month';
        try { localStorage.setItem('fin_home_budget_scope', this._hpBudgetScope); } catch (e) { /* ignore */ }
        this.renderHomePage();
      };
    });
    const bindSubs = root => {
      if (!root) return;
      root.querySelectorAll('[data-hpsub]').forEach(b => {
        b.onclick = () => {
          this._hpSub = b.dataset.hpsub;
          root.querySelectorAll('[data-hpsub]').forEach(x => x.classList.toggle('on', x === b));
        };
      });
    };
    bindSubs(el.querySelector('#hp-subs'));
    el.querySelectorAll('[data-hpcat]').forEach(b => {
      b.onclick = () => {
        const name = b.dataset.hpcat;
        this._hpCat = name;
        el.querySelectorAll('[data-hpcat]').forEach(x => x.classList.toggle('on', x === b));
        const c = this.catByName(lid, name);
        const subs = (c && c.subs) || [];
        this._hpSub = subs[0] || '';
        const box = el.querySelector('#hp-subs');
        if (!box) return;
        box.innerHTML = subs.length
          ? subs.map(s => '<button type="button" class="hp-sub' + (s === this._hpSub ? ' on' : '') + '" data-hpsub="' + esc(s) + '">' + esc(s) + '</button>').join('')
          : '<span class="hp-empty-line">该分类暂无小类</span>';
        bindSubs(box);
      };
    });
    el.querySelectorAll('[data-hp-go]').forEach(b => {
      b.onclick = () => { location.hash = b.dataset.hpGo; };
    });
    const amountEl = el.querySelector('#hp-amount');
    const noteEl = el.querySelector('#hp-note');
    const saveBtn = el.querySelector('#hp-save');
    const save = () => {
      // 500ms 内重复点击/回车防抖：乐观写入是同步的，避免连点记成两笔
      if (Date.now() - (this._hpLastSave || 0) < 500) return;
      const amount = parseFloat(amountEl.value);
      if (!amount || !isFinite(amount) || amount <= 0) return this.toast('请输入正确金额', 'err');
      const catName = this._hpCat;
      if (!catName) return this.toast('请先选择分类', 'err');
      const subName = this._hpSub || '';
      const cat = this.catByName(lid, catName);
      /* 记账前记录旧列表位置，入账后用 FLIP 让旧记录平滑下滑 */
      const oldRects = new Map();
      const listEl = el.querySelector('.hp-recs');
      if (listEl) listEl.querySelectorAll('.hp-rec').forEach(row => {
        if (row.dataset.recId) oldRects.set(row.dataset.recId, row.getBoundingClientRect());
      });
      /* 乐观更新：本地先插入并立即渲染，云端写入在后台完成；失败会自动撤回 */
      const rec = this.optimisticAdd({
        ledger_id: lid,
        category: catName,
        sub: subName || ((cat && cat.subs && cat.subs[0]) || ''),
        amount,
        note: noteEl.value.trim(),
        favorite: false,
        tags: [],
        rating: 0,
        date: today,
        image: null,
        kind: this.kindOf(lid, catName)
      });
      this._hpLastSave = Date.now();
      this.toast('已记一笔 ' + fmtMoney(amount), 'ok');
      this._hpCat = catName;
      this._hpSub = subName;
      this.animateRecentInsert(document.getElementById('view-home'), oldRects, rec && rec.id);
    };
    if (saveBtn) saveBtn.onclick = save;
    el.querySelector('#hp-more').onclick = () => this.addRecordModal(lid, todayStr(), this._hpCat || null, null);
    if (amountEl) amountEl.addEventListener('keydown', e => { if (e.key === 'Enter') save(); });
  },

  /* 最近记录插入动效：旧记录 FLIP 下滑，新记录淡入上浮 */
  animateRecentInsert(root, oldRects, newId) {
    if (!root) return;
    const prevMap = oldRects || new Map();
    const newKey = newId == null ? '' : String(newId);
    const list = root.querySelector('.hp-recs');
    if (!list) return;
    const rows = Array.from(list.querySelectorAll('.hp-rec'));
    let hasShift = false;
    rows.forEach(row => {
      const id = row.dataset.recId;
      const prev = id ? prevMap.get(id) : null;
      if (prev) {
        const delta = prev.top - row.getBoundingClientRect().top;
        if (Math.abs(delta) > 0.5) {
          row.style.transition = 'none';
          row.style.transform = 'translateY(' + delta + 'px)';
          hasShift = true;
        }
      } else if (newKey && id === newKey) {
        row.classList.add('hp-rec-enter');
      }
    });
    if (!hasShift && !list.querySelector('.hp-rec-enter')) return;
    void list.offsetHeight;
    rows.forEach(row => {
      if (!row.style.transform) return;
      row.style.transition = 'transform .55s cubic-bezier(.22, 1, .36, 1)';
      row.style.transform = 'translateY(0)';
    });
    setTimeout(() => {
      rows.forEach(row => { row.style.transition = ''; row.style.transform = ''; });
      list.querySelectorAll('.hp-rec-enter').forEach(row => row.classList.remove('hp-rec-enter'));
    }, 720);
  },

  /* ---------- 记账本主页（顶部快捷横排 + 日历/列表视图） ---------- */
  // 快捷按钮使用记录（localStorage，按设备）：最近使用的小类排最前
  quickMru() {
    try { return JSON.parse(localStorage.getItem('fin_quick_mru') || '[]'); } catch (_) { return []; }
  },
  touchQuickMru(cat, sub) {
    const key = (cat || '') + '||' + (sub || '');
    const arr = this.quickMru().filter(k => k !== key);
    arr.unshift(key);
    try { localStorage.setItem('fin_quick_mru', JSON.stringify(arr.slice(0, 32))); } catch (_) {}
  },
  /* 快捷条模板排序：最近使用的排最前，其余保持模板原顺序 */
  quickTpls(lid) {
    const mru = this.quickMru();
    return this.state.templates.filter(t => t.ledger_id === lid).slice().sort((a, b) => {
      const ia = mru.indexOf(a.category + '||' + a.sub), ib = mru.indexOf(b.category + '||' + b.sub);
      return (ia >= 0 ? ia : 9999) - (ib >= 0 ? ib : 9999);
    });
  },
  quickBtnHTML(t) {
    return `
          <button class="qbtn" data-cat="${esc(t.category)}" data-sub="${esc(t.sub)}" title="${esc(t.category)} · ${esc(t.sub)}">
            <span class="qemoji">${tplIconHTML(t)}</span>
            <span class="qlabel">${esc(tplShort(t))}</span>
          </button>`;
  },
  /* 快捷条交互：点击按钮即记为最近使用并置顶；溢出时显示左右翻页箭头 */
  bindQuickBar(lid) {
    const view = document.getElementById('view-ledger');
    const wrap = document.getElementById('qwrap');
    const bar = document.getElementById('qbar');
    if (!view || !wrap || !bar) return;
    const bindBtns = () => {
      view.querySelectorAll('.qbtn').forEach(b => {
        b.onclick = () => {
          // 点一下就把该模板提到最前，不用等保存记账
          this.touchQuickMru(b.dataset.cat, b.dataset.sub);
          this.refreshQuickBar(lid);
          this.addRecordModal(lid, todayStr(), b.dataset.cat, b.dataset.sub);
        };
      });
    };
    bindBtns();
    bar._qBindBtns = bindBtns;
    const qL = document.getElementById('qnav-l'), qR = document.getElementById('qnav-r');
    const qUpd = () => {
      const max = bar.scrollWidth - bar.clientWidth;
      const canL = bar.scrollLeft > 2, canR = bar.scrollLeft < max - 2;
      wrap.classList.toggle('can-l', canL);
      wrap.classList.toggle('can-r', canR);
      qL.classList.toggle('on', canL);
      qR.classList.toggle('on', canR);
    };
    qL.onclick = () => bar.scrollBy({ left: -bar.clientWidth, behavior: 'smooth' });
    qR.onclick = () => bar.scrollBy({ left: bar.clientWidth, behavior: 'smooth' });
    // 同一 qbar 元素会在不整页重渲染时复用，滚动监听只绑一次
    if (bar._qScroll) bar.removeEventListener('scroll', bar._qScroll);
    bar._qScroll = () => {
      wrap.classList.add('qtouch');
      clearTimeout(bar._qTimer);
      bar._qTimer = setTimeout(() => { qUpd(); wrap.classList.remove('qtouch'); }, 1200);
      qUpd();
    };
    bar.addEventListener('scroll', bar._qScroll, { passive: true });
    bar._qUpd = qUpd;
    qUpd();
  },
  /* 排序变化后只重建快捷按钮（不整页重渲染），滚动回到最左 */
  refreshQuickBar(lid) {
    const bar = document.getElementById('qbar');
    if (!bar) return;
    bar.innerHTML = this.quickTpls(lid).map(t => this.quickBtnHTML(t)).join('');
    bar.scrollLeft = 0;
    if (bar._qBindBtns) bar._qBindBtns();
    if (bar._qUpd) bar._qUpd();
  },
  /* ---------- 统一页面标题 ---------- */
  pageHeadHTML(route) {
    const lid = this.state.currentLedgerId;
    const month = thisMonth();
    const recs = this.recsOf(lid).filter(r => monthOf(r.date) === month);
    let eyebrow = '', title = '', sub = '', actions = '';
    if (route === 'ledger') {
      eyebrow = 'LEDGER · ' + month.replace('-', '.');
      title = '记账本';
      sub = '本月 ' + recs.length + ' 笔记录 · 支出 ' + fmtMoney(recs.filter(r => (r.kind || this.kindOf(lid, r.category)) !== 'income').reduce((s, r) => s + (Number(r.amount) || 0), 0));
      actions = '<button class="btn btn-primary" id="ph-add">＋ 记一笔</button>';
    } else if (route === 'wishlist') {
      const all = this.state.records.filter(r => r.favorite);
      const using = all.filter(r => this.wishStatusOf(r).key === '使用中').length;
      eyebrow = 'WISHLIST · COLLECTION';
      title = '好物仓库';
      sub = '共 ' + all.length + ' 件心仪好物 · 使用中 ' + using + ' 件';
    } else if (route === 'bills') {
      const bills = this.state.bills || [];
      eyebrow = 'RECURRING · BILLS';
      title = '待办账单';
      sub = '共 ' + bills.length + ' 条待办 · 周期性固定支出集中管理';
    } else if (route === 'rental') {
      eyebrow = 'RENTAL · ' + (this.state.rentalMonth || month).replace('-', '.');
      title = '出租屋';
      sub = '固定费用、装修与软装支出统一归档';
    } else if (route === 'budget') {
      eyebrow = 'BUDGET · ' + String(new Date().getFullYear());
      title = '预算设置';
      sub = '关注类目月度规划 · 年度总控';
    } else if (route === 'stats') {
      const sst = this.state.stats || {};
      eyebrow = 'ANALYTICS · ' + (sst.period === 'year'
        ? String(sst.year || new Date().getFullYear())
        : (sst.month ? sst.month.replace('-', '.') : month.replace('-', '.')));
      title = '统计';
      sub = '账单复盘、大类排行与账户盘点';
    } else if (route === 'settings') {
      eyebrow = 'PREFERENCES · WORKSPACE';
      title = '设置';
      sub = '账号、云端同步与数据管理';
    } else if (route === 'home') {
      return '';
    }
    return '<div class="page-head"><div><div class="eyebrow">' + eyebrow + '</div><h1>' + title + '</h1><div class="sub">' + sub + '</div></div>'
      + (actions ? '<div class="actions">' + actions + '</div>' : '') + '</div>';
  },

  renderLedgerHome() {
    const el = document.getElementById('view-ledger');
    const lid = this.state.currentLedgerId;
    const home = this.state.home;
    const searching = this.searchActive();
    const showList = searching || home.mode === 'list';
    // 搜索框在列表区、随视图重渲染，先记住焦点，渲染后恢复（防抖触发重渲染时不丢焦点）
    const searchFocused = document.activeElement && document.activeElement.id === 'search-input';
    const s = this.monthSummary(lid, thisMonth());

    // 快捷记账：日历上方横排一行，按钮直接取自本账本的「快捷模板」（设置页增删即时生效）；
    // 最近使用的排最前，其余保持模板顺序。该账本没有模板时整条隐藏。
    const qTpls = this.quickTpls(lid);
    const quickHTML = qTpls.map(t => this.quickBtnHTML(t)).join('');

    const listRecs = showList ? this.filteredRecs() : [];
    el.innerHTML = this.pageHeadHTML('ledger') + `
      <div class="home-summary">
        <div class="hs-item"><span>本月支出</span><b class="expense">${fmtMoney(s.expense)}</b></div>
        <div class="hs-item"><span>本月收入</span><b class="income">${fmtMoney(s.income)}</b></div>
        <div class="hs-item"><span>本月结余</span><b style="color:${s.balance >= 0 ? 'var(--purple)' : 'var(--danger)'}">${fmtMoney(s.balance)}</b></div>
      </div>
      ${qTpls.length ? `<section class="card ledger-quick">
        <div class="card-head">
          <div class="card-title">快捷记一笔</div>
          <span class="badge badge-gray">常用 ${qTpls.length} 个</span>
        </div>
        <div class="qwrap" id="qwrap">
          <button type="button" class="qnav qnav-l" id="qnav-l" aria-label="上一页"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg></button>
          <div class="qbar" id="qbar">${quickHTML}</div>
          <button type="button" class="qnav qnav-r" id="qnav-r" aria-label="下一页"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg></button>
        </div>
      </section>` : ''}
      <section class="cal-pane ledger-pane">
        <div class="ledger-top">
          <div class="home-view-bar">
            <div class="home-tabs">
              <button data-lm="calendar" class="${showList ? '' : 'on'}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M8 3v4M16 3v4M3.5 10h17"/></svg>日历
              </button>
              <button data-lm="list" class="${showList ? 'on' : ''}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/></svg>列表
              </button>
            </div>
          </div>
          <div class="pane-search-row">
            <div class="search-box" id="search-box">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/></svg>
              <input id="search-input" type="text" placeholder="搜索账单（备注 / 大类 / 小类 / 金额 / 日期）" autocomplete="off" value="${esc(this.state.search.q)}">
              <button type="button" class="ts-clear" id="search-clear"${this.state.search.q ? '' : ' hidden'} title="清空">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>
              </button>
              <span class="ts-div"></span>
              <button type="button" class="ts-filter${this.hasFilters() ? ' on' : ''}" id="filter-btn" title="筛选（大类 / 账本 / 日期范围）">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M7 12h10M10 18h4"/></svg>
              </button>
            </div>
          </div>
        </div>
        <div id="search-banner-slot">${this.searchBannerHTML()}</div>
        <div class="cal-pane-bar"${showList ? ' hidden' : ''}>
          <div class="seg">
            <button data-hv="week" class="${home.view === 'week' ? 'on' : ''}">周</button>
            <button data-hv="month" class="${home.view === 'month' ? 'on' : ''}">月</button>
            <button data-hv="year" class="${home.view === 'year' ? 'on' : ''}">年</button>
          </div>
          <div class="cal-pane-nav">
            <button class="btn btn-ghost btn-sm" data-hnav="-1">‹</button>
            <b id="hp-title" style="min-width:120px;text-align:center;font-size:13px"></b>
            <button class="btn btn-ghost btn-sm" data-hnav="1">›</button>
            <button class="btn btn-ghost btn-sm" data-htoday>今天</button>
          </div>
        </div>
        <div id="home-calendar"${showList ? ' hidden' : ''}></div>
        <div id="home-list"${showList ? '' : ' hidden'}></div>
      </section>`;

    const phAdd = el.querySelector('#ph-add');
    if (phAdd) phAdd.onclick = () => this.addRecordModal(lid, todayStr(), this._hpCat || null, null);

    // 快捷按钮 → 带出分类记账；点击即置顶，溢出翻页箭头一并绑定
    this.bindQuickBar(lid);
    // 日历 / 列表视图切换（搜索中点任一视图 = 退出搜索并切到该视图）
    el.querySelectorAll('[data-lm]').forEach(b => {
      b.onclick = () => {
        const m = b.dataset.lm;
        if (this.searchActive()) {
          this.clearSearch();
          this.state.home.mode = m;
          this.renderLedgerHome();
          return;
        }
        home.mode = m; this.renderLedgerHome();
      };
    });
    // 周/月/年切换 / 翻页
    el.querySelectorAll('[data-hv]').forEach(b => {
      b.onclick = () => { home.view = b.dataset.hv; this.renderLedgerHome(); };
    });
    el.querySelectorAll('[data-hnav]').forEach(b => {
      b.onclick = () => { this.homeNav(Number(b.dataset.hnav)); this.renderLedgerHome(); };
    });
    el.querySelector('[data-htoday]').onclick = () => { home.anchor = todayStr(); this.renderLedgerHome(); };

    // 搜索横幅：筛选条件 chip 移除 / 一键清除
    this.bindSearchBanner(el);

    // 搜索框 / 筛选按钮（元素随视图重渲染，每次重新绑定）
    this.bindSearchBox();

    if (showList) this.renderRecTable(el.querySelector('#home-list'), listRecs, { kw: this.state.search.q });
    else this.renderHomeCalendar();
    this.enhanceSelects(el);

    // 恢复搜索框焦点与光标（意外重渲染不该打断输入）
    if (searchFocused) {
      const si = el.querySelector('#search-input');
      if (si) {
        si.focus();
        const n = si.value.length;
        try { si.setSelectionRange(n, n); } catch (e) { /* ignore */ }
      }
    }
  },

  /* 搜索横幅事件绑定（chip 移除 / 清除）；root 为视图或横幅 slot */
  bindSearchBanner(root) {
    if (!root) return;
    root.querySelectorAll('[data-rm]').forEach(b => {
      b.onclick = () => {
        const s = this.state.search, v = b.dataset.v;
        if (b.dataset.rm === 'cat') s.cats = s.cats.filter(x => x !== v);
        else if (b.dataset.rm === 'ledger') s.ledgers = s.ledgers.filter(x => x !== v);
        else { s.from = ''; s.to = ''; }
        this.state.list.page = 1;
        this.refreshResults();
      };
    });
    const sc = root.querySelector('[data-sbclear]');
    if (sc) sc.onclick = () => this.clearSearch();
  },

  /* ---------- 局部刷新记账本面板（搜索输入时用）----------
   * 只更新 视图切换条/横幅/日历与列表显隐，不重建搜索框等框架元素——
   * 重建会取消中文输入法（IME）的拼音组合，导致永远输不完中文 */
  refreshLedgerPane() {
    if (this.state.route !== 'ledger') return;
    const el = document.getElementById('view-ledger');
    if (!el) return;
    const searching = this.searchActive();
    const showList = searching || this.state.home.mode === 'list';

    // 视图切换条：高亮 + 计数
    const bar = el.querySelector('.home-view-bar');
    if (bar) {
      bar.querySelectorAll('[data-lm]').forEach(b => b.classList.toggle('on', (b.dataset.lm === 'list') === showList));
      let cnt = bar.querySelector('.hvb-count');
      if (showList) {
        const n = this.filteredRecs().length;
        if (!cnt) { cnt = document.createElement('span'); cnt.className = 'hvb-count'; bar.appendChild(cnt); }
        cnt.textContent = '共 ' + n + ' 条' + (searching ? '（搜索结果）' : '');
      } else if (cnt) cnt.remove();
    }

    // 搜索横幅
    const slot = el.querySelector('#search-banner-slot');
    if (slot) {
      slot.innerHTML = this.searchBannerHTML();
      this.bindSearchBanner(slot);
    }

    // 日历 / 列表显隐与内容
    const calBar = el.querySelector('.cal-pane-bar');
    const cal = el.querySelector('#home-calendar');
    const list = el.querySelector('#home-list');
    if (calBar) calBar.hidden = showList;
    if (cal) cal.hidden = showList;
    if (list) list.hidden = !showList;
    if (showList) this.renderRecTable(list, this.filteredRecs(), { kw: this.state.search.q });
    else this.renderHomeCalendar();

    this.renderSearchUI();
  },

  /* ---------- 搜索 / 筛选 ---------- */
  searchActive() {
    const s = this.state.search;
    return !!(s.q || s.cats.length || s.ledgers.length || s.from || s.to);
  },
  hasFilters() {
    const s = this.state.search;
    return !!(s.cats.length || s.ledgers.length || s.from || s.to);
  },
  /* 关键词命中：大类 / 小类 / 备注 / 金额 / 日期（日期支持 2025-12-15、12-15、12/15、20251215、12月15日） */
  matchQuery(r, kw) {
    if (!kw) return true;
    const k = String(kw).toLowerCase();
    const amt = Number(r.amount) || 0;
    const fields = [
      r.category, r.sub, r.note, r.date,
      r.date.slice(5), r.date.slice(5).replace('-', '/'), r.date.replace(/-/g, ''),
      r.date.slice(0, 4) + '年' + r.date.slice(5, 7) + '月' + r.date.slice(8, 10) + '日',
      String(amt), String(Math.abs(amt)), amt.toFixed(2), Math.abs(amt).toFixed(2), fmtMoney(amt)
    ];
    return fields.some(f => f != null && String(f).toLowerCase().indexOf(k) >= 0);
  },
  /* 全量筛选 + 排序（搜索与账单列表共用） */
  filteredRecs() {
    const st = this.state;
    const recs = st.records.filter(r => {
      if (!this.matchQuery(r, st.search.q)) return false;
      if (st.search.cats.length && st.search.cats.indexOf(r.category) < 0) return false;
      if (st.search.ledgers.length && st.search.ledgers.indexOf(r.ledger_id) < 0) return false;
      if (st.search.from && r.date < st.search.from) return false;
      if (st.search.to && r.date > st.search.to) return false;
      return true;
    });
    const dir = st.list.sortDir === 'asc' ? 1 : -1;
    recs.sort((a, b) => {
      let c = 0;
      if (st.list.sortKey === 'amount') c = (Number(a.amount) || 0) - (Number(b.amount) || 0);
      else if (st.list.sortKey === 'category') c = String(a.category || '').localeCompare(String(b.category || ''), 'zh-Hans-CN');
      else c = a.date < b.date ? -1 : a.date > b.date ? 1 : (String(a.created_at || '') < String(b.created_at || '') ? -1 : 1);
      return c * dir;
    });
    return recs;
  },
  searchBannerHTML() {
    const s = this.state.search;
    if (!this.searchActive()) return '';
    const n = this.filteredRecs().length;
    const chips = [];
    if (s.q) chips.push('<span class="sf-chip">「' + esc(s.q) + '」</span>');
    s.cats.forEach(c => chips.push('<span class="sf-chip">大类：' + esc(c) + '<button type="button" data-rm="cat" data-v="' + esc(c) + '" title="移除该筛选">✕</button></span>'));
    s.ledgers.forEach(id => {
      const l = this.state.ledgers.find(x => x.id === id);
      chips.push('<span class="sf-chip">账本：' + esc(l ? l.name : '') + '<button type="button" data-rm="ledger" data-v="' + id + '" title="移除该筛选">✕</button></span>');
    });
    if (s.from || s.to) chips.push('<span class="sf-chip">' + (s.from || '最早') + ' 至 ' + (s.to || '最近') + '<button type="button" data-rm="date" title="移除该筛选">✕</button></span>');
    return '<div class="search-banner">'
      + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/></svg>'
      + '<span class="sb-count">命中 <b>' + n + '</b> 条</span>'
      + '<div class="sb-chips">' + chips.join('') + '</div>'
      + '<button type="button" class="sb-clear" data-sbclear>清除</button>'
      + '</div>';
  },

  /* ---------- 账单列表（表格：表头排序 + 每页 50 条 + 关键词高亮） ---------- */
  renderRecTable(host, recs, opts) {
    if (!host) return;
    const kw = (opts && opts.kw) || '';
    const st = this.state.list;
    const total = recs.length;
    const shown = Math.min(total, st.page * LIST_PAGE_SIZE);
    const multiLedger = this.state.ledgers.length > 1;
    const shownRecs = recs.slice(0, shown);
    const incRec = r => (r.kind || this.kindOf(r.ledger_id, r.category)) === 'income';
    const sum = (list, income) => list.reduce((s, r) => s + (incRec(r) === income ? Math.abs(Number(r.amount) || 0) : 0), 0);
    const expTotal = sum(recs, false), incTotal = sum(recs, true);
    const today = todayStr();
    const WD = ['周日','周一','周二','周三','周四','周五','周六'];
    const wdOf = d => { const x = new Date(d + 'T00:00:00'); return isNaN(x) ? '' : WD[x.getDay()]; };
    const arrow = k => st.sortKey === k ? (st.sortDir === 'asc' ? ' ↑' : ' ↓') : '';

    // 按日期分组，组内保持当前排序
    const groups = [];
    const index = new Map();
    shownRecs.forEach(r => {
      if (!index.has(r.date)) { index.set(r.date, groups.length); groups.push({ date: r.date, rows: [] }); }
      groups[index.get(r.date)].rows.push(r);
    });

    const groupHTML = groups.map(g => {
      const gExp = sum(g.rows, false), gInc = sum(g.rows, true);
      const isToday = g.date === today;
      const rowsHTML = g.rows.map(r => {
        const inc = incRec(r);
        const amt = Math.abs(Number(r.amount) || 0);
        const lg = this.state.ledgers.find(l => l.id === r.ledger_id);
        const title = r.sub || r.category || '未分类';
        const meta = [r.category, r.note, r.list_id ? ('清单 · ' + (r.list_title || '未命名清单')) : '', r.rental ? '🏠 出租屋' : '', multiLedger && lg ? lg.name : ''].filter(Boolean).join(' · ');
        return '<div class="lrow' + (r.list_id ? ' is-list' : '') + '" data-rid="' + r.id + '" data-lid="' + r.ledger_id + '">'
          + '<span class="rec-ico">' + catEmoji(r.category) + '</span>'
          + '<div class="rec-main"><b>' + hlKw(title, kw) + '</b><span>' + hlKw(meta, kw) + '</span></div>'
          + '<span class="rec-amt' + (inc ? ' income' : ' val-expense') + '">' + (inc ? '+' : '−') + hlKw(fmtMoney(amt), kw) + '</span>'
          + '</div>';
      }).join('');
      return '<div class="list-group">'
        + '<div class="list-group-head"><span class="lg-date"><b>' + esc(g.date.slice(5, 7)) + '月' + esc(g.date.slice(8, 10)) + '日</b>'
        + '<small>' + wdOf(g.date) + (isToday ? ' · 今天' : '') + '</small></span>'
        + '<span class="lg-total">' + (gExp ? '支出 ' + fmtMoney(gExp) : '收入 ' + fmtMoney(gInc)) + '</span></div>'
        + rowsHTML + '</div>';
    }).join('');

    host.innerHTML = `
      <div class="ledger-list">
        <div class="list-sum">
          <span>共 <b>${total}</b> 笔</span>
          <span>支出 <b>${fmtMoney(expTotal)}</b></span>
          <span>收入 <b>${fmtMoney(incTotal)}</b></span>
        </div>
        <div class="list-sort">
          <span>排序</span>
          <button type="button" data-sort="date" class="${st.sortKey === 'date' ? 'on' : ''}">日期${arrow('date')}</button>
          <button type="button" data-sort="amount" class="${st.sortKey === 'amount' ? 'on' : ''}">金额${arrow('amount')}</button>
          <button type="button" data-sort="category" class="${st.sortKey === 'category' ? 'on' : ''}">大类${arrow('category')}</button>
        </div>
        ${groups.length ? groupHTML : '<div class="empty" style="padding:38px 0"><p>' + (this.searchActive() ? '没有匹配的账单，换个关键词或放宽筛选试试' : '还没有账单记录，记一笔吧') + '</p></div>'}
        ${total > shown ? '<div class="list-more"><button class="btn btn-ghost" data-more>加载更多（还有 ' + (total - shown) + ' 条）</button></div>' : ''}
      </div>`;

    host.querySelectorAll('[data-sort]').forEach(b => {
      b.onclick = () => {
        const k = b.dataset.sort;
        if (st.sortKey === k) st.sortDir = st.sortDir === 'asc' ? 'desc' : 'asc';
        else { st.sortKey = k; st.sortDir = 'desc'; }
        st.page = 1;
        this.renderRecTable(host, this.filteredRecs(), { kw: this.state.search.q });
      };
    });
    host.querySelectorAll('.lrow[data-rid]').forEach(row => {
      row.onclick = () => this.openRecordEditor(row.dataset.rid, row.dataset.lid);
    });
    const more = host.querySelector('[data-more]');
    if (more) more.onclick = () => { st.page++; this.renderRecTable(host, this.filteredRecs(), { kw: this.state.search.q }); };
  },

  /* ---------- 顶部搜索框 / 筛选浮层 ---------- */
  /* 「/」快捷聚焦搜索框（document 级只绑一次；非记账本页先跳过去） */
  bindSearchShortcut() {
    if (this._searchCutBound) return;
    this._searchCutBound = true;
    document.addEventListener('keydown', e => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const ae = document.activeElement;
      if (ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName)) return;
      if (document.getElementById('app-view').hidden) return;
      e.preventDefault();
      const focusIt = () => { const si = document.getElementById('search-input'); if (si) si.focus(); };
      if (this.state.route !== 'ledger') { location.hash = '#/ledger'; setTimeout(focusIt, 80); }
      else focusIt();
    });
  },
  /* 搜索框 / 清空 / 筛选按钮：元素在列表区内、随 renderLedgerHome 重建，每次渲染后重新绑定 */
  bindSearchBox() {
    const $ = id => document.getElementById(id);
    const inp = $('search-input');
    if (!inp) return;
    let timer = null;
    let composing = false; // 中文输入法拼音组合中：不搜索、不重渲染（否则组合被取消，永远输不完中文）
    const schedule = (ms) => { clearTimeout(timer); timer = setTimeout(() => this.applySearch(inp.value), ms); };
    inp.addEventListener('compositionstart', () => { composing = true; clearTimeout(timer); });
    inp.addEventListener('compositionend', () => { composing = false; schedule(140); }); // 选词落字后才搜索
    inp.addEventListener('input', e => {
      if (composing || (e && e.isComposing)) return; // 拼音字母逐个落入框里，忽略
      schedule(140);
    });
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); this.applySearch(inp.value); }
      if (e.key === 'Escape') { clearTimeout(timer); inp.value = ''; this.applySearch(''); inp.blur(); }
    });
    const clr = $('search-clear');
    if (clr) clr.onclick = () => { inp.value = ''; this.applySearch(''); inp.focus(); };
    const fb = $('filter-btn');
    if (fb) fb.onclick = e => { e.stopPropagation(); this.toggleFilterPop(); };
    this.renderSearchUI();
  },
  applySearch(q) {
    const v = (q || '').trim();
    const wasActive = this.searchActive();
    const changed = v !== this.state.search.q;
    this.state.search.q = v;
    this.state.list.page = 1;
    const nowActive = this.searchActive();
    if (nowActive && !wasActive) this._modeBeforeSearch = this.state.home.mode; // 记住进入搜索前的视图
    if (!nowActive && wasActive && this._modeBeforeSearch) this.state.home.mode = this._modeBeforeSearch;
    if (nowActive && this.state.route !== 'ledger') {
      this.state.home.mode = 'list';
      location.hash = '#/ledger'; // hashchange → route() → 列表结果
      this.renderSearchUI();
      return;
    }
    if (changed || nowActive) this.refreshLedgerPane(); // 局部刷新：不重建搜索框（IME 组合不被打断）
    this.renderSearchUI();
  },
  clearSearch() {
    const s = this.state.search;
    s.q = ''; s.cats = []; s.ledgers = []; s.from = ''; s.to = '';
    this.state.list.page = 1;
    if (this._modeBeforeSearch) { this.state.home.mode = this._modeBeforeSearch; this._modeBeforeSearch = null; }
    const inp = document.getElementById('search-input');
    if (inp) inp.value = '';
    this.closeFilterPop();
    this.renderSearchUI();
    if (this.state.route === 'ledger') this.refreshLedgerPane();
  },
  refreshResults() {
    if (this.searchActive()) {
      if (this.state.route !== 'ledger') { this.state.home.mode = 'list'; location.hash = '#/ledger'; }
      else this.refreshLedgerPane();
    } else if (this.state.route === 'ledger') {
      this.refreshLedgerPane();
    }
    this.renderSearchUI();
    const cnt = document.getElementById('fp-count');
    if (cnt) cnt.textContent = '命中 ' + this.filteredRecs().length + ' 条';
  },
  renderSearchUI() {
    const clr = document.getElementById('search-clear');
    if (clr) clr.hidden = !this.state.search.q;
    const fb = document.getElementById('filter-btn');
    if (fb) fb.classList.toggle('on', this.hasFilters());
  },
  toggleFilterPop() {
    if (document.getElementById('filter-pop')) this.closeFilterPop();
    else this.openFilterPop();
  },
  openFilterPop() {
    this.closeFilterPop();
    const s = this.state.search;
    const catNames = [];
    this.state.categories.forEach(c => { if (c.name && catNames.indexOf(c.name) < 0) catNames.push(c.name); });
    const pop = document.createElement('div');
    pop.className = 'filter-pop';
    pop.id = 'filter-pop';
    pop.innerHTML = `
      <div class="fp-sec">
        <div class="fp-title">账本</div>
        <div class="fp-opts">${this.state.ledgers.map(l =>
      '<label class="fp-opt"><input type="checkbox" data-f="ledger" value="' + l.id + '"' + (s.ledgers.indexOf(l.id) >= 0 ? ' checked' : '') + '><span>' + esc(l.name) + '</span></label>').join('') || '<div class="fp-empty">暂无账本</div>'}</div>
      </div>
      <div class="fp-sec">
        <div class="fp-title">大类</div>
        <div class="fp-cats">${catNames.map(c =>
      '<label class="fp-opt"><input type="checkbox" data-f="cat" value="' + esc(c) + '"' + (s.cats.indexOf(c) >= 0 ? ' checked' : '') + '><span>' + esc(c) + '</span></label>').join('')}</div>
      </div>
      <div class="fp-sec">
        <div class="fp-title">日期范围</div>
        <div class="fp-dates">
          <input type="text" class="cal-input" readonly placeholder="开始日期" data-f="from" data-cal-mode="day" data-date="${esc(s.from)}" value="${esc(s.from)}">
          <span>至</span>
          <input type="text" class="cal-input" readonly placeholder="结束日期" data-f="to" data-cal-mode="day" data-date="${esc(s.to)}" value="${esc(s.to)}">
        </div>
      </div>
      <div class="fp-foot">
        <button type="button" class="btn btn-ghost btn-sm" data-freset>重置</button>
        <span class="fp-count" id="fp-count"></span>
      </div>`;
    document.body.appendChild(pop);
    // 定位到筛选按钮下方居中
    const btn = document.getElementById('filter-btn');
    const r = btn.getBoundingClientRect();
    const pw = pop.offsetWidth;
    pop.style.left = Math.max(8, Math.min(r.left + r.width / 2 - pw / 2, window.innerWidth - pw - 8)) + 'px';
    pop.style.top = (r.bottom + 8) + 'px';
    // 勾选/改期即时生效
    pop.addEventListener('change', e => {
      const t = e.target, f = t.dataset.f;
      if (f === 'ledger') s.ledgers = Array.from(pop.querySelectorAll('[data-f="ledger"]:checked')).map(i => i.value);
      else if (f === 'cat') s.cats = Array.from(pop.querySelectorAll('[data-f="cat"]:checked')).map(i => i.value);
      else if (f === 'from' || f === 'to') s[f] = t.value;
      else return;
      this.state.list.page = 1;
      this.refreshResults();
    });
    // 日期范围：自定义日历
    pop.querySelectorAll('[data-cal-mode="day"]').forEach(inp => {
      inp.onclick = () => this.openCalendar(inp, 'day');
    });
    pop.querySelector('[data-freset]').onclick = () => {
      s.cats = []; s.ledgers = []; s.from = ''; s.to = '';
      this.state.list.page = 1;
      this.closeFilterPop();
      this.refreshResults();
    };
    const cnt = document.getElementById('fp-count');
    if (cnt) cnt.textContent = '命中 ' + this.filteredRecs().length + ' 条';
    this._fpOut = e => {
      const cp = document.getElementById('cal-pop');
      if (cp && cp.contains(e.target)) return; // 日历浮层内点击不关闭筛选
      if (!pop.contains(e.target) && e.target !== btn && !btn.contains(e.target)) this.closeFilterPop();
    };
    this._fpKey = e => { if (e.key === 'Escape') this.closeFilterPop(); };
    setTimeout(() => {
      document.addEventListener('mousedown', this._fpOut, true);
      document.addEventListener('keydown', this._fpKey, true);
    }, 0);
  },
  closeFilterPop() {
    const p = document.getElementById('filter-pop');
    if (p) p.remove();
    if (this._fpOut) { document.removeEventListener('mousedown', this._fpOut, true); this._fpOut = null; }
    if (this._fpKey) { document.removeEventListener('keydown', this._fpKey, true); this._fpKey = null; }
  },

  homeNav(step) {
    const home = this.state.home;
    if (home.view === 'week') {
      const d = new Date(home.anchor + 'T00:00:00');
      d.setDate(d.getDate() + step * 7);
      home.anchor = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    } else if (home.view === 'month') {
      const [y, m] = home.anchor.split('-').map(Number);
      const d = new Date(y, m - 1 + step, 1);
      home.anchor = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-01';
    } else {
      const y = Number(home.anchor.slice(0, 4)) + step;
      home.anchor = y + '-01-01';
    }
  },

  weekDays(anchor) {
    const d = new Date(anchor + 'T00:00:00');
    const dow = (d.getDay() + 6) % 7; // 周一=0
    const out = [];
    for (let i = 0; i < 7; i++) {
      const x = new Date(d);
      x.setDate(d.getDate() - dow + i);
      out.push(x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'));
    }
    return out;
  },

  renderHomeCalendar() {
    const el = document.getElementById('view-ledger');
    const lid = this.state.currentLedgerId;
    const home = this.state.home;
    const host = el.querySelector('#home-calendar');
    const kindOfR = r => r.kind || this.kindOf(lid, r.category);
    const titleEl = el.querySelector('#hp-title');

    if (home.view === 'week') {
      const days = this.weekDays(home.anchor);
      const [y0, m0] = days[0].split('-').map(Number);
      const [y1, m1, d1] = days[6].split('-').map(Number);
      titleEl.textContent = (y0 === y1 ? '' : y0 + ' 年 ') + m0 + ' 月 ' + days[0].slice(8) + ' 日 - ' + m1 + ' 月 ' + d1 + ' 日';
      const recsByDate = {};
      this.recsOf(lid).forEach(r => { (recsByDate[r.date] = recsByDate[r.date] || []).push(r); });
      const wd = '一二三四五六日';
      host.innerHTML = '<div class="wk-grid">' + days.map(d => {
        const recs = recsByDate[d] || [];
        const tdy = d === todayStr();
        return `
        <div class="wk-col${tdy ? ' today' : ''}" data-date="${d}">
          <div class="wk-col-head">
            <span class="wk-head-mid"><span class="wk-wd">周${wd[(new Date(d + 'T00:00:00').getDay() + 6) % 7]}</span><span class="wk-date">${d.slice(5).replace('-', '/')}</span></span>
            <button type="button" class="wk-plus" data-add="${d}" title="记一笔">+</button>
          </div>
          <div class="wk-body">
            ${recs.length ? recs.map(r => {
              const inc = kindOfR(r) === 'income';
              return `<div class="wk-rec${inc ? ' income' : ''}${r.list_id ? ' is-list' : ''}" data-rid="${r.id}" title="${esc(r.category)}${r.sub ? ' · ' + esc(r.sub) : ''}｜${fmtMoney(r.amount)}${r.note ? '｜' + esc(r.note) : ''}${r.list_id ? '｜清单：' + esc(r.list_title || '') : ''}">
                <div class="wk-rec-cat">${catEmoji(r.category)} ${esc(r.category)}</div>
                ${r.sub ? `<div class="wk-rec-sub">${subEmoji(r.sub)} ${esc(r.sub)}</div>` : ''}
                ${r.note ? `<div class="wk-rec-note">${esc(r.note)}</div>` : ''}
                ${r.list_id ? `<div class="wk-rec-list">🧾 ${esc(r.list_title || '清单')}</div>` : ''}
                <div class="wk-rec-amt">${inc ? '+' : ''}${fmtMoney(r.amount)}</div>
              </div>`;
            }).join('') : '<div class="wk-empty">无记录</div>'}
          </div>
          ${(() => { const exp = recs.reduce((n, r) => n + (kindOfR(r) === 'income' ? 0 : (Number(r.amount) || 0)), 0); const inc = recs.reduce((n, r) => n + (kindOfR(r) === 'income' ? (Number(r.amount) || 0) : 0), 0); const net = inc - exp; return net ? '<div class="wk-day-foot">' + (net > 0 ? '<span class="in">+' + fmtMoney(net) + '</span>' : '−' + fmtMoney(Math.abs(net))) + '</div>' : ''; })()}
        </div>`;
      }).join('') + '</div>';
      // 移动端周视图横向滚动：本周自动定位到今日（居中），非本周停周一
      const grid = host.querySelector('.wk-grid');
      if (grid) {
        const todayCol = grid.querySelector('.wk-col.today');
        if (todayCol) {
          const left = (todayCol.offsetLeft - grid.offsetLeft) - (grid.clientWidth - todayCol.offsetWidth) / 2;
          grid.scrollLeft = Math.max(0, left);
        } else {
          grid.scrollLeft = 0;
        }
      }
    } else if (home.view === 'month') {
      const [y, m] = home.anchor.split('-').map(Number);
      titleEl.textContent = y + ' 年 ' + m + ' 月';
      const dim = new Date(y, m, 0).getDate();
      const startDow = (new Date(y, m - 1, 1).getDay() + 6) % 7; // 周一起始
      const prevDim = new Date(y, m - 1, 0).getDate();
      const mk = (yy, mm, dd) => {
        const dt = new Date(yy, mm - 1, dd);
        return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
      };
      if (home.sel.slice(0, 7) !== home.anchor.slice(0, 7)) home.sel = home.anchor.slice(0, 7) + '-01';
      const recsByDate = {};
      this.recsOf(lid).forEach(r => { (recsByDate[r.date] = recsByDate[r.date] || []).push(r); });
      const mkCell = (dd, key, out) => {
        const recs = out ? [] : (recsByDate[key] || []);
        const tdy = key === todayStr();
        const sel = !out && key === home.sel;
        const exp = out ? 0 : recs.reduce((n, r) => n + (kindOfR(r) === 'income' ? 0 : (Number(r.amount) || 0)), 0);
        const inc = out ? 0 : recs.reduce((n, r) => n + (kindOfR(r) === 'income' ? (Number(r.amount) || 0) : 0), 0);
        return `
        <div class="m2cell${out ? ' out' : ''}${tdy ? ' today' : ''}${sel ? ' sel' : ''}" data-date="${key}">
          <div class="m2-top">
            <span class="m2-num">${dd}</span>
            ${out ? '' : '<button type="button" class="m2-plus" data-add="' + key + '" title="记一笔">+</button>'}
          </div>
          ${exp ? '<div class="m2-amt">−' + fmtMoney(exp) + '</div>' : (inc ? '<div class="m2-amt in">+' + fmtMoney(inc) + '</div>' : '')}
          ${recs.length ? '<div class="m2-dots">' + '<i></i>'.repeat(Math.min(recs.length, 4)) + '</div>' : ''}
        </div>`;
      };
      let cells = '';
      for (let i = 0; i < startDow; i++) cells += mkCell(prevDim - startDow + 1 + i, mk(y, m - 1, prevDim - startDow + 1 + i), true);
      for (let dd = 1; dd <= dim; dd++) cells += mkCell(dd, mk(y, m, dd), false);
      const tail = (7 - (startDow + dim) % 7) % 7;
      for (let i = 1; i <= tail; i++) cells += mkCell(i, mk(y, m + 1, i), true);
      const wdHead = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'].map(w => '<div class="m2-wd">' + w + '</div>').join('');
      const selRecs = (recsByDate[home.sel] || []).slice();
      const selExp = selRecs.reduce((n, r) => n + (kindOfR(r) === 'income' ? 0 : (Number(r.amount) || 0)), 0);
      const selInc = selRecs.reduce((n, r) => n + (kindOfR(r) === 'income' ? (Number(r.amount) || 0) : 0), 0);
      const selD = new Date(home.sel + 'T00:00:00');
      const selWd = isNaN(selD) ? '' : ['周日','周一','周二','周三','周四','周五','周六'][selD.getDay()];
      const detailHead = '<div class="m2-detail-head"><b>' + home.sel.slice(5, 7) + '月' + home.sel.slice(8, 10) + '日 · ' + selWd + '</b><span>' + (selExp ? '支出 ' + fmtMoney(selExp) : '') + (selExp && selInc ? ' · ' : '') + (selInc ? '收入 ' + fmtMoney(selInc) : '') + (selRecs.length ? '' : '暂无记录') + '</span></div>';
      const detailRows = selRecs.map(r => {
        const inc = kindOfR(r) === 'income';
        const lg = this.state.ledgers.find(l => l.id === r.ledger_id);
        const meta = [r.category, r.note, r.list_id ? ('清单 · ' + (r.list_title || '未命名清单')) : '', r.rental ? '🏠 出租屋' : '', this.state.ledgers.length > 1 && lg ? lg.name : ''].filter(Boolean).join(' · ');
        return '<div class="lrow' + (r.list_id ? ' is-list' : '') + '" data-rid="' + r.id + '"><span class="rec-ico">' + catEmoji(r.category) + '</span>'
          + '<div class="rec-main"><b>' + esc(r.sub || r.category) + '</b><span>' + esc(meta) + '</span></div>'
          + '<span class="rec-amt' + (inc ? ' income' : '') + '">' + (inc ? '+' : '−') + fmtMoney(Math.abs(Number(r.amount) || 0)) + '</span></div>';
      }).join('');
      host.innerHTML = '<div class="m2-head">' + wdHead + '</div><div class="m2-grid">' + cells + '</div>'
        + '<div class="m2-detail">' + detailHead + (detailRows || '<div class="m2-detail-empty">这一天还没有记录</div>') + '</div>';
    } else {
      const y = Number(home.anchor.slice(0, 4));
      titleEl.textContent = y + ' 年';
      const months = [];
      let exp = 0;
      for (let mm = 1; mm <= 12; mm++) {
        const month = y + '-' + String(mm).padStart(2, '0');
        const ss = this.monthSummary(lid, month);
        exp += ss.expense;
        months.push({ mm, ...ss });
      }
      const maxExp = Math.max(1, ...months.map(o => o.expense));
      host.innerHTML = '<div class="y2-grid">' + months.map(o => `
        <button class="y2-card" data-ym="${y}-${String(o.mm).padStart(2, '0')}-01">
          <div class="y2-m">${o.mm} 月<small>${o.count ? o.count + ' 笔' : '—'}</small></div>
          <div class="y2-row"><b class="expense${o.count ? '' : ' dim'}">${o.count ? fmtMoney(o.expense) : '—'}</b></div>
          <div class="y2-bar"><i style="width:${o.expense ? Math.max(6, o.expense / maxExp * 100) : 0}%"></i></div>
        </button>`).join('') + '</div>';
    }

    // 事件绑定
    host.querySelectorAll('[data-add]').forEach(b => {
      b.onclick = (e) => { e.stopPropagation(); this.addRecordModal(lid, b.dataset.add, null, null, false, true); };
    });
    host.querySelectorAll('.m2-detail .lrow[data-rid]').forEach(row => {
      row.onclick = () => this.openRecordEditor(row.dataset.rid, lid);
    });
    host.querySelectorAll('.wk-rec, .m2-rec').forEach(item => {
      item.onclick = () => {
        if (item._skipClick) { item._skipClick = false; return; }
        this.openRecordEditor(item.dataset.rid, lid);
      };
      // 右键菜单：删除该账单
      item.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.openRecMenu(e.clientX, e.clientY, item.dataset.rid);
      };
      // 拖拽改期
      this.bindRecDrag(item);
    });
    host.querySelectorAll('.wk-col, .m2cell').forEach(col => {
      col.onclick = (e) => {
        if (e.target.closest('.wk-rec, .m2-rec, [data-add]')) return;
        if (col.classList.contains('out')) return;
        if (col.classList.contains('m2cell')) { home.sel = col.dataset.date; this.renderHomeCalendar(); return; }
        this.addRecordModal(lid, col.dataset.date);
      };
    });
    host.querySelectorAll('.y2-card').forEach(c => {
      c.onclick = () => { home.view = 'month'; home.anchor = c.dataset.ym; home.sel = c.dataset.ym; this.renderLedgerHome(); };
    });
  },

  alertStripHTML(alerts) {
    const over = alerts.filter(a => a.level === 'over');
    const warn = alerts.filter(a => a.level === 'warn');
    const cls = over.length ? 'red' : '';
    const icon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 2.5 20h19L12 3z"/><path d="M12 10v4.5M12 17.5v.5"/></svg>';
    const parts = [];
    if (over.length) parts.push('<b>' + over.length + ' 个小类已超支：</b>' + over.map(a => esc(a.sub)).join('、'));
    if (warn.length) parts.push('<b>' + warn.length + ' 个小类接近限额：</b>' + warn.map(a => esc(a.sub) + '（' + Math.round(a.pct * 100) + '%）').join('、'));
    return '<div class="alert-strip ' + cls + '">' + icon + '<span>' + parts.join('；') + '</span></div>';
  },

  /* ---------- 视图：好物仓库（多标签） ---------- */
  renderWishlist() {
    const el = document.getElementById('view-wishlist');
    const lid = this.state.currentLedgerId;
    const all = this.recsOf(lid).filter(r => r.favorite);
    const f = this.state.wish;

    // 标签导航计数（按全部好物统计，一个物品可计入多个标签）
    const tagCounts = {};
    all.forEach(r => recTags(r).forEach(t => { tagCounts[t] = (tagCounts[t] || 0) + 1; }));
    // 各大类物品总数
    const catCounts = {};
    GOODS_TAG_GROUPS.forEach(g => {
      const tags = g.subs.length ? g.subs.map(s => g.name + '-' + s) : [g.name];
      catCounts[g.name] = tags.reduce((n, t) => n + (tagCounts[t] || 0), 0);
    });
    const openCats = Array.isArray(f.open) ? f.open : [];

    let items = all;
    const cats = Array.isArray(f.cats) ? f.cats : [];
    if (f.tag) items = all.filter(r => recTags(r).includes(f.tag));
    else if (cats.length) items = all.filter(r => { const ts = recTags(r); return cats.some(c => ts.includes(c) || ts.some(t => t.indexOf(c + '-') === 0)); });
    const sorters = {
      'date-desc': (a, b) => (a.date < b.date ? 1 : -1),
      'date-asc': (a, b) => (a.date > b.date ? 1 : -1),
      'amt-desc': (a, b) => b.amount - a.amount,
      'days-desc': (a, b) => this.wishDaysCost(b).days - this.wishDaysCost(a).days,
      'cost-asc': (a, b) => {
        const v = r => { const p = parseFloat(this.wishDaysCost(r).costText); return isFinite(p) ? p : Infinity; };
        const va = v(a), vb = v(b);
        return va === vb ? 0 : (va < vb ? -1 : 1);
      }
    };
    if (f.sort === 'status' || !sorters[f.sort]) f.sort = 'date-desc'; // 旧配置归一
    // 排序固定按状态分组（使用中→未使用→闲置中→已弃用），组内按所选维度次级排序；已弃用始终最后
    const sec = sorters[f.sort];
    items = [...items].sort((a, b) => {
      const ra = STATUS_RANK[this.wishStatusOf(a).key], rb = STATUS_RANK[this.wishStatusOf(b).key];
      if (ra !== rb) return ra - rb;
      return sec(a, b);
    });

    const usingN = all.filter(r => this.wishStatusOf(r).key === '使用中').length;
    const idleN = all.filter(r => this.wishStatusOf(r).key === '闲置中').length;
    const totalValue = all.reduce((n, r) => n + (Number(r.amount) || 0), 0);

    el.innerHTML = this.pageHeadHTML('wishlist') + `
      <div class="home-summary wish-summary">
        <div class="hs-item"><span>全部好物</span><b>${all.length}</b></div>
        <div class="hs-item"><span>使用中</span><b>${usingN}</b></div>
        <div class="hs-item"><span>闲置中</span><b>${idleN}</b></div>
        <div class="hs-item"><span>累计价值</span><b>${fmtMoney(totalValue)}</b></div>
      </div>
      <div class="card">
        <div class="card-head">
          <div>
            <div class="card-title">分类与筛选</div>
            <div class="card-sub">${f.tag ? '标签 · ' + this.tagEmoHTML(f.tag) + esc(goodsTagShort(f.tag)) + '　' : cats.length ? '分类 · ' + cats.map(esc).join('、') + '　' : ''}共 ${items.length} 件 · 记账时勾选「心仪物品」并选择标签即可收入这里</div>
          </div>
        </div>
        <div class="wish-cats" id="w-cats">
          <div class="wc-row">
            <button class="wc-chip${(!f.tag && !cats.length) ? ' on' : ''}" data-cat="">全部<b>${all.length}</b></button>
            ${GOODS_TAG_GROUPS.map(g =>
              '<button class="wc-chip' + (cats.includes(g.name) ? ' on' : '') + '" data-cat="' + esc(g.name) + '" title="点击选中/取消，再点展开小类">' + esc(g.name) + '<b>' + (catCounts[g.name] || 0) + '</b>' + (g.subs.length ? '<i class="wc-ar">▾</i>' : '') + '</button>').join('')}
          </div>
          ${GOODS_TAG_GROUPS.filter(g => openCats.includes(g.name)).map(g => {
            const tags = g.subs.length ? g.subs.map(s => g.name + '-' + s) : [g.name];
            return '<div class="wc-subs">' + tags.map(t =>
              '<button class="wc-sub' + (f.tag === t ? ' on' : '') + ((tagCounts[t] || 0) ? '' : ' zero') + '" data-tag="' + esc(t) + '" title="' + esc(t) + '">' + this.tagEmoHTML(t) + esc(goodsTagShort(t)) + '<b>' + (tagCounts[t] || 0) + '</b></button>').join('') + '</div>';
          }).join('')}
        </div>
        <div class="filter-bar">
          <div class="field" style="min-width:190px"><label>排序</label>
            <select id="w-sort">
              <option value="date-desc" ${f.sort === 'date-desc' ? 'selected' : ''}>日期 · 最新</option>
              <option value="date-asc" ${f.sort === 'date-asc' ? 'selected' : ''}>日期 · 最早</option>
              <option value="amt-desc" ${f.sort === 'amt-desc' ? 'selected' : ''}>金额 · 从高到低</option>
              <option value="days-desc" ${f.sort === 'days-desc' ? 'selected' : ''}>陪伴天数 · 从长到短</option>
              <option value="cost-asc" ${f.sort === 'cost-asc' ? 'selected' : ''}>每日成本 · 从低到高</option>
            </select>
          </div>
        </div>
      </div>
      <div class="wish-grid" id="wish-grid"></div>`;

    el.querySelector('#w-sort').onchange = e => { this.state.wish.sort = e.target.value; this.renderWishlist(); };
    el.querySelectorAll('#w-cats .wc-chip[data-cat]').forEach(ch => {
      ch.onclick = () => {
        const cat = ch.dataset.cat;
        const w = this.state.wish;
        if (!cat) { w.cats = []; w.tag = ''; w.open = []; } // 「全部」：清空分类与展开态
        else {
          const i = w.cats.indexOf(cat);
          if (i >= 0) { // 再点：取消勾选并收起
            w.cats.splice(i, 1);
            const j = w.open.indexOf(cat);
            if (j >= 0) w.open.splice(j, 1);
          } else { // 首点：勾选高亮并展开小类
            w.cats.push(cat); w.tag = '';
            if (!w.open.includes(cat)) w.open.push(cat);
          }
        }
        this.renderWishlist();
      };
    });
    el.querySelectorAll('#w-cats .wc-sub[data-tag]').forEach(ch => {
      ch.onclick = () => {
        const t = ch.dataset.tag;
        this.state.wish.tag = this.state.wish.tag === t ? '' : t;
        this.renderWishlist();
      };
    });
    this.enhanceSelects(el);

    const grid = el.querySelector('#wish-grid');
    if (!items.length) {
      grid.innerHTML = '<div class="empty" style="grid-column:1/-1"><p>' + (f.tag || cats.length ? '该分类下还没有好物' : '还没有心仪物品<br>在记账时勾选「心仪物品」就会自动出现在这里') + '</p>';
      return;
    }
    grid.innerHTML = items.map(r => {
      const name = r.note || (r.category + ' · ' + r.sub);
      const st = this.wishStatusOf(r);
      const imgs = this.recImages(r);
      return `
      <div class="wish-card" data-wid="${r.id}">
        <div class="wish-body">
          <div class="wish-head">
            <div class="wish-head-main">
              <div class="wish-top-line">
                <div class="wish-name"><span class="wn-txt">${esc(name)}</span></div>
                <button type="button" class="wst st-${st.cls}" data-act="status" title="点击切换状态">${st.key}</button>
              </div>
              <div class="wish-amount">${fmtMoney(r.amount)}</div>
              ${r.attribute ? '<div class="wish-attr">' + esc(r.attribute) + '</div>' : ''}
            </div>
            <div class="wish-imgbox" data-act="img" title="${imgs.length ? '点击查看大图' : (r._imgLoaded === true ? '点击添加图片' : '图片加载中')}">
              ${imgs.length
                ? '<img src="' + esc(this.cardThumbOf(imgs[0]) || imgs[0]) + '" alt="" loading="lazy" decoding="async">' + (imgs.length > 1 ? '<span class="wi-cnt">1/' + imgs.length + '</span>' : '')
                : (r._imgLoaded === true
                    ? '<span class="wi-ph"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h1.7l1.4-2h6.8l1.4 2h1.7A2.5 2.5 0 0 1 21 8.5v8A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z"/><circle cx="12" cy="12.5" r="3.2"/></svg>添加图片</span>'
                    : '<span class="wi-loading"><i></i></span>')}
            </div>
          </div>
          <div class="wish-meta">${this.wishMetaHTML(r)}</div>
          <div class="wish-tags" data-act="tags" title="点击编辑标签">${this.wishTagsHTML(recTags(r))}</div>
        </div>
      </div>`;
    }).join('');
    this.cacheWishThumbs(items);

    grid.querySelectorAll('.wish-card').forEach(card => {
      const rid = card.dataset.wid;
      card.onclick = () => {
        const rec = this.state.records.find(r => r.id === rid);
        if (rec) this.editRecord(rid, rec.ledger_id);
      };
      card.querySelectorAll('[data-act]').forEach(el => {
        el.onclick = async (e) => {
          e.stopPropagation(); // 图片框/状态/标签不触发整卡编辑
          const act = el.dataset.act;
          const rec = this.state.records.find(r => r.id === rid);
          if (!rec) return;
          if (act === 'img') {
            if (rec._imgLoaded !== true) await this.ensureImages([rec]);
            const imgs = this.recImages(rec);
            if (imgs.length) this.openWishLight(imgs, 0);
            else await this.addWishImages(rid);
          } else if (act === 'status') {
            this.openWishStatusPop(rid, el);
          } else if (act === 'tags') {
            this.openWishTagPop(rid, el);
          }
        };
      });
    });
    // 图片按需加载：卡片先用占位图成型（打开即见），图片到位后原地补图
    this.ensureImages(items).then(() => this._paintWishImages());
  },

  /* ---------- 好物卡片：图片/状态/标签辅助与浮层 ---------- */
  /* 有效图片列表（images 多图列权威；缺列时回退老数据单图 image） */
  recImages(r) {
    if (!r) return [];
    let imgs = r.images;
    if (typeof imgs === 'string') {
      try { const p = JSON.parse(imgs); imgs = Array.isArray(p) ? p : [imgs]; }
      catch (e) { imgs = [imgs]; }
    }
    if (Array.isArray(imgs)) {
      const list = imgs.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim());
      if (list.length) return list;
    }
    const one = r.image || r.image_url || r.img || '';
    return typeof one === 'string' && one.trim() ? [one.trim()] : [];
  },
  /* 卡片小图本地缓存：把看过的链接图压成 176px 的 dataURL 存在 localStorage，
     下次打开（包括 Ctrl+F5 强刷）直接出图，不用再请求原站。图床不允许跨域时自动跳过。 */
  _thumbStoreKey: 'fin_card_thumbs_v1',
  loadThumbs() {
    if (this._thumbs) return this._thumbs;
    try { this._thumbs = JSON.parse(localStorage.getItem(this._thumbStoreKey) || '{}') || {}; }
    catch (e) { this._thumbs = {}; }
    return this._thumbs;
  },
  saveThumbs() {
    try {
      const t = this._thumbs || {};
      const keys = Object.keys(t);
      if (keys.length > 240) keys.slice(0, keys.length - 240).forEach(k => { delete t[k]; });
      localStorage.setItem(this._thumbStoreKey, JSON.stringify(t));
    } catch (e) {
      // 配额超限：丢掉一半重试一次，失败就放弃缓存
      try {
        const t = this._thumbs || {};
        Object.keys(t).slice(0, Math.ceil(Object.keys(t).length / 2)).forEach(k => { delete t[k]; });
        localStorage.setItem(this._thumbStoreKey, JSON.stringify(t));
      } catch (e2) { /* ignore */ }
    }
  },
  cardThumbOf(src) {
    if (!src || !/^https?:\/\//i.test(src)) return '';
    const t = this.loadThumbs();
    return t && t[src] ? t[src] : '';
  },
  async cacheCardThumb(src) {
    if (!src || !/^https?:\/\//i.test(src) || this.cardThumbOf(src)) return;
    this._thumbJobs = this._thumbJobs || new Set();
    if (this._thumbJobs.has(src)) return;
    this._thumbJobs.add(src);
    try {
      const resp = await fetch(src, { mode: 'cors', credentials: 'omit' });
      if (!resp.ok) return;
      const blob = await resp.blob();
      let img = null, objUrl = '';
      if (window.createImageBitmap) {
        img = await createImageBitmap(blob);
      } else {
        objUrl = URL.createObjectURL(blob);
        img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = objUrl; });
      }
      const S = 176;
      const c = document.createElement('canvas');
      c.width = c.height = S;
      const g = c.getContext('2d');
      const w = img.width || img.naturalWidth, h = img.height || img.naturalHeight;
      if (!w || !h) return;
      const scale = Math.max(S / w, S / h);
      const dw = w * scale, dh = h * scale;
      g.drawImage(img, (S - dw) / 2, (S - dh) / 2, dw, dh);
      if (img.close) img.close();
      if (objUrl) URL.revokeObjectURL(objUrl);
      const data = c.toDataURL('image/jpeg', 0.72);
      if (data && data.length < 60000) { this.loadThumbs()[src] = data; this.saveThumbs(); }
    } catch (e) { /* 跨域或解码失败：保持直接用原图 */ }
    finally { this._thumbJobs.delete(src); }
  },
  cacheWishThumbs(recs) {
    const todo = [];
    (recs || []).forEach(r => {
      const src = (this.recImages(r)[0] || '');
      if (src && /^https?:\/\//i.test(src) && !this.cardThumbOf(src) && todo.indexOf(src) < 0) todo.push(src);
    });
    let i = 0;
    const step = () => {
      if (i >= todo.length || i >= 30) return;
      this.cacheCardThumb(todo[i++]).then(() => { if (i < todo.length && i < 30) setTimeout(step, 80); });
    };
    step();
  },
  /* 卡片只要 88px 的小图，没必要下几 MB 原图：
     按常见图床的缩放规则把地址换成 200px 缩略图，认不出的图床原样返回。
     点开大图仍用原链接，清晰度不受影响。 */
  thumbUrl(src, size) {
    const s = size || 200;
    try {
      if (!/^https?:\/\//i.test(src)) return src;
      const u = new URL(src);
      const host = u.hostname.toLowerCase();
      // 阿里 CDN（淘宝 / 天猫 / 1688）：文件名后加 _200x200.jpg
      if (/(^|\.)alicdn\.com$/.test(host) && /\.(jpe?g|png|webp)$/i.test(u.pathname)) {
        u.pathname = u.pathname.replace(/_\d+x\d+\.(jpe?g|png|webp)$/i, '') + '_' + s + 'x' + s + '.jpg';
        return u.href;
      }
      // 京东：/n0/jfs/xx → /s200x200_jfs/xx
      if (/(^|\.)360buyimg\.com$/.test(host) && /\/(n\d|imgzone)\/jfs\//.test(u.pathname)) {
        u.pathname = u.pathname.replace(/\/(n\d|imgzone)\/jfs\//, '/s' + s + 'x' + s + '_jfs/');
        return u.href;
      }
      // 七牛 / 小红书 / 拼多多等支持 imageView2（斜杠不能被编码，手工拼）
      if (/(xhscdn\.com|pddpic\.com|qbox\.me|qiniucdn\.com)$/.test(host)) {
        const q = 'imageView2/2/w/' + s;
        u.search = u.search ? u.search + '&' + q : '?' + q;
        return u.href;
      }
      // 阿里云 OSS
      if (/\.aliyuncs\.com$/.test(host)) {
        const q = 'x-oss-process=image/resize,w_' + s;
        u.search = u.search ? u.search + '&' + q : '?' + q;
        return u.href;
      }
      return src;
    } catch (e) { return src; }
  },
  /* 图片按需加载：records 列表查询已排除 images（base64 单张 60–120KB），
     只有真的要展示图片的地方（好物仓库、编辑弹窗、大图灯箱）才补一次，按记录标记 _imgLoaded。
     同一记录并发调用会复用同一个请求，避免「还在拉图时追加图片」把原图覆盖掉。 */
  _imgJobs: new Map(),     // id -> Promise<map|null>，null 表示这次取图失败，不标记已加载、下次重试
  async ensureImages(recs) {
    // 暖启动会在恢复会话之前先画快照，此时 user.id 还是空的。
    // 用匿名身份去查会被 RLS 过滤成空数组且不报错，图片就会被误判成「本来就没有」而永久显示占位插画。
    if (Store.mode === 'supabase' && !(Store.user && Store.user.id)) return false;
    const need = (recs || []).filter(r => r && r.id && r._imgLoaded !== true);
    if (!need.length) return false;
    const ids = [...new Set(need.map(r => r.id))];
    const missing = ids.filter(id => !this._imgJobs.has(id));
    if (missing.length) {
      const job = Store.fetchImages(missing)
        .catch(e => { console.warn('图片加载失败', e); return null; });
      const settled = job.then(map => {
        missing.forEach(id => this._imgJobs.delete(id));
        return map;
      });
      missing.forEach(id => this._imgJobs.set(id, settled));
    }
    const maps = await Promise.all(ids.map(id => this._imgJobs.get(id)));
    const byId = {};
    ids.forEach((id, i) => { byId[id] = maps[i]; });
    let got = false;
    // 结果要回填给所有等待中的记录对象：取图期间 loadData/快照渲染会整体替换 state.records，
    // 只写回发起请求的那批对象的话，新渲染出来的卡片会一直停在占位插画。
    need.forEach(r => {
      const map = byId[r.id];
      if (!map || !(r.id in map)) return;   // 失败或没返回：保持未加载，下次渲染自动重试
      r._imgLoaded = true;
      const imgs = map[r.id];
      if (imgs && imgs.length) { r.images = imgs; got = true; }
    });
    return got;
  },
  /* 图片到位后原地补图：不重排、不闪烁、不打断滚动 */
  _paintWishImages() {
    document.querySelectorAll('.wish-card').forEach(card => {
      const rec = this.state.records.find(r => r.id === card.dataset.wid);
      const box = card.querySelector('.wish-imgbox');
      if (!rec || !box) return;
      const imgs = this.recImages(rec);
      if (!imgs.length) return;
      const src = this.cardThumbOf(imgs[0]) || imgs[0];
      const cur = box.querySelector('img');
      if (cur && cur.getAttribute('src') === src) return;
      box.innerHTML = '<img src="' + esc(src) + '" alt="" loading="lazy" decoding="async">' + (imgs.length > 1 ? '<span class="wi-cnt">1/' + imgs.length + '</span>' : '');
      box.title = '点击查看大图';
    });
  },
  /* 选本地图片（可多选）并压缩，返回 dataURL 数组 */
  pickImages() {
    return new Promise(resolve => {
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = 'image/*'; inp.multiple = true;
      inp.onchange = async () => {
        const files = Array.from(inp.files || []);
        const out = [];
        for (const f of files) {
          try { out.push(await compressImage(f)); }
          catch (e) { this.toast(e.message || '图片处理失败', 'err'); }
        }
        resolve(out);
      };
      inp.click();
    });
  },
  /* 卡片占位图点击：直接选图上传（多张） */
  async addWishImages(rid) {
    if (Store.missingCol('records', 'images')) { this.toast('请先到设置页补一次建表 SQL（补 images 列）'); return; }
    const rec = this.state.records.find(r => r.id === rid);
    if (!rec) return;
    // 图片是懒加载的：先确保拿到已有图片再追加；没取到就中止，别用空数组覆盖掉原图
    if (rec._imgLoaded !== true) await this.ensureImages([rec]);
    if (rec._imgLoaded !== true) { this.toast('图片信息还没加载出来，请稍后重试', 'err'); return; }
    this.toast('图片处理中…');
    const added = await this.pickImages();
    if (!added.length) return;
    const next = [...this.recImages(rec), ...added];
    const ok = await Store.update('records', rid, { images: next });
    if (ok === false) { this.toast('图片保存失败，请重试'); return; }
    rec.images = next;
    const box = document.querySelector('.wish-card[data-wid="' + rid + '"] [data-act="img"]');
    if (box) {
      box.innerHTML = '<img src="' + esc(this.cardThumbOf(next[0]) || next[0]) + '" alt="" loading="lazy" decoding="async">' + (next.length > 1 ? '<span class="wi-cnt">1/' + next.length + '</span>' : '');
      this.cacheCardThumb(next[0]);
      box.title = '点击查看大图';
    }
    this.toast('已添加 ' + added.length + ' 张图片', 'ok');
  },
  /* 合法图片链接（http/https；拒绝 javascript: 等伪协议） */
  isImgUrl(s) {
    try { const u = new URL(String(s || '').trim()); return u.protocol === 'http:' || u.protocol === 'https:'; }
    catch (e) { return false; }
  },
  /* 粘贴图片链接加入 images：只存 URL 字符串，不下载不转存，零存储占用 */
  /* 图片链接输入（校验+去重），返回新的图片数组；取消/非法返回 null（不入库） */
  async promptImageLink(curImgs) {
    const url = await this.promptDialog('图片链接', '粘贴图片网址（http:// 或 https:// 开头）');
    if (!url) return null;
    if (!this.isImgUrl(url)) { this.toast('链接格式不正确，需以 http:// 或 https:// 开头', 'err'); return null; }
    if (curImgs.includes(url)) { this.toast('该链接已经添加过了', 'err'); return null; }
    return [...curImgs, url];
  },
  async addImageLink(rid, curImgs, onAdded) {
    if (Store.missingCol('records', 'images')) { this.toast('请先到设置页补一次建表 SQL（补 images 列）'); return; }
    const next = await this.promptImageLink(curImgs);
    if (!next) return;
    const ok = await Store.update('records', rid, { images: next });
    if (ok === false) { this.toast('保存失败，请重试', 'err'); return; }
    onAdded(next);
    this.toast('已添加图片链接', 'ok');
  },
  /* 大图查看：左右箭头切换 + 计数 + 点背景/Esc 关闭；网络图片显示「打开原图」 */
  openWishLight(imgs, idx) {
    this.closeWishLight();
    let i = idx;
    const wrap = document.createElement('div');
    wrap.className = 'wish-light';
    wrap.id = 'wish-light';
    wrap.innerHTML =
      '<button type="button" class="wl-btn wl-prev" title="上一张" style="display:' + (imgs.length > 1 ? '' : 'none') + '">‹</button>' +
      '<img id="wl-img" src="' + esc(imgs[i]) + '" alt="">' +
      '<button type="button" class="wl-btn wl-next" title="下一张" style="display:' + (imgs.length > 1 ? '' : 'none') + '">›</button>' +
      '<div class="wl-cnt">' + (i + 1) + ' / ' + imgs.length + '</div>' +
      '<a class="wl-open" id="wl-open" href="' + esc(imgs[i]) + '" target="_blank" rel="noopener" title="打开原图" style="display:none">↗</a>' +
      '<button type="button" class="wl-close" title="关闭">✕</button>';
    document.body.appendChild(wrap);
    const img = wrap.querySelector('#wl-img'), cnt = wrap.querySelector('.wl-cnt'), openBtn = wrap.querySelector('#wl-open');
    const show = () => {
      img.src = imgs[i];
      cnt.textContent = (i + 1) + ' / ' + imgs.length;
      const net = /^https?:\/\//i.test(imgs[i]);
      openBtn.style.display = net ? '' : 'none';
      if (net) openBtn.href = imgs[i];
    };
    img.onerror = () => { if (/^https?:\/\//i.test(imgs[i])) this.toast('图片加载失败，对方网站可能不允许外嵌，可点右上角「打开原图」', 'err'); };
    wrap.querySelector('.wl-prev').onclick = e => { e.stopPropagation(); i = (i - 1 + imgs.length) % imgs.length; show(); };
    wrap.querySelector('.wl-next').onclick = e => { e.stopPropagation(); i = (i + 1) % imgs.length; show(); };
    wrap.querySelector('.wl-close').onclick = e => { e.stopPropagation(); this.closeWishLight(); };
    wrap.onclick = () => this.closeWishLight();
    this._wlKey = e => {
      if (e.key === 'Escape') this.closeWishLight();
      if (e.key === 'ArrowLeft' && imgs.length > 1) { i = (i - 1 + imgs.length) % imgs.length; show(); }
      if (e.key === 'ArrowRight' && imgs.length > 1) { i = (i + 1) % imgs.length; show(); }
    };
    document.addEventListener('keydown', this._wlKey, true);
  },
  closeWishLight() {
    const p = document.getElementById('wish-light');
    if (p) p.remove();
    if (this._wlKey) { document.removeEventListener('keydown', this._wlKey, true); this._wlKey = null; }
  },
  /* 当前状态（老数据无 status：心标 → 使用中，否则闲置中） */
  wishStatusOf(r) {
    const s = String((r && r.status) || '').trim();
    return WISH_STATUS_LIST.find(x => x.key === s) || (r && r.favorite ? WISH_STATUS_LIST[0] : WISH_STATUS_LIST[1]);
  },

  /* ---------- 季节自动切换（好物仓库） ---------- */
  seasonCfgKey() { try { return 'fin_season_' + (Store.user ? (Store.user.email || 'local') : 'local'); } catch (e) { return 'fin_season_local'; } },
  seasonLockKey() { try { return 'fin_season_lock_' + (Store.user ? (Store.user.email || 'local') : 'local'); } catch (e) { return 'fin_season_lock_local'; } },
  loadSeasonConfig() {
    try {
      const raw = localStorage.getItem(this.seasonCfgKey());
      if (raw) {
        const p = JSON.parse(raw);
        if (p && typeof p === 'object') { const d = defaultSeasonMonths(); for (let i = 1; i <= 12; i++) if (!p[i]) p[i] = d[i]; return p; }
      }
    } catch (e) { /* ignore */ }
    return defaultSeasonMonths();
  },
  saveSeasonConfig(cfg) { try { localStorage.setItem(this.seasonCfgKey(), JSON.stringify(cfg)); } catch (e) { /* ignore */ } },
  loadSeasonLocks() { try { const raw = localStorage.getItem(this.seasonLockKey()); return new Set(raw ? JSON.parse(raw) : []); } catch (e) { return new Set(); } },
  /* 手动改过状态的好物，加入锁定集合，自动季节逻辑不再触碰它 */
  addSeasonLock(id) { try { const s = this.loadSeasonLocks(); s.add(id); localStorage.setItem(this.seasonLockKey(), JSON.stringify([...s])); } catch (e) { /* ignore */ } },
  currentSeason() { return seasonOfMonth(this.loadSeasonConfig(), new Date().getMonth() + 1); },
  /* 执行一次季节自动切换：仅切换「衣裤鞋袜」类、有季节标签、且当前为 使用中/闲置中 的好物；跳过 未使用/已弃用 与手动锁定项 */
  async applySeasonStatus() {
    const season = this.currentSeason();
    const locks = this.loadSeasonLocks();
    const updates = [];
    for (const r of this.state.records) {
      if (!r.favorite) continue;
      const target = seasonTargetStatus(r, season);
      if (!target) continue;
      const cur = this.wishStatusOf(r).key;
      if (cur !== '使用中' && cur !== '闲置中') continue; // 未使用/已弃用 不受自动切换影响
      if (locks.has(r.id)) continue; // 手动覆盖优先
      if (target === cur) continue;
      updates.push({ r, target });
    }
    for (const { r, target } of updates) {
      // 仅在 使用中↔闲置中 间切换状态，保留原 status_since（已陪伴天数不清零、不跳变）
      const ok = await Store.update('records', r.id, { status: target });
      if (ok !== false) { r.status = target; }
    }
    if (updates.length && this.state.route === 'wishlist') this.renderWishlist();
    return updates.length;
  },
  /* 旧版季节自动切换曾把 status_since 重置为切换当天（已陪伴天数因此变成 1 天）：
   * 若该好物未手动锁定、且起始日落在旧版缺陷窗口内 → 判定为被误重置 */
  isSinceClobbered(r, since) {
    if (!since) return false;
    if (this.loadSeasonLocks().has(r.id)) return false;
    if (!r.date || !(r.date < since)) return false;
    return WISH_STATUS_BUG_DATES.indexOf(since) >= 0;
  },
  /* 自动自愈好物数据（进入应用时静默执行，用户无需任何操作）：
   *  1) 已弃用 / 已磬用：补写定格快照（购入日 → 弃用日 的天数 + 每日成本），写入后永久冻结
   *  2) 使用中 / 闲置中：旧版季节自动切换把 status_since 重置成切换日（已陪伴显示 1 天）→ 恢复为按购入日起算
   * 幂等：修完即为正确值，再次执行无任何改动 */
  async autoRepairWishData() {
    const ACTIVE = ['使用中', '闲置中'], FROZEN = ['已弃用', '已磬用'];
    const locks = this.loadSeasonLocks();
    const todo = [];
    for (const r of this.state.records) {
      if (!r.favorite) continue;
      const key = this.wishStatusOf(r).key;
      const fz = parseWishSince(r.status_since);
      if (FROZEN.includes(key)) {
        if (fz.snap) continue; // 已有定格快照
        const end = fz.date || todayStr();              // 弃用日
        const days = daysBetween(r.date || end, end);   // 购入日 → 弃用日
        const cost = days > 0 ? (Number(r.amount) || 0) / days : NaN;
        const val = fmtWishSince(end, days, isFinite(cost) ? cost : null);
        if (val !== (r.status_since || '')) todo.push({ id: r.id, patch: { status_since: val } });
      } else if (ACTIVE.includes(key)) {
        if (!fz.date || locks.has(r.id)) continue;        // 手动改过状态的以用户设置为准
        if (!this.isSinceClobbered(r, fz.date)) continue;  // 起始日不在旧版缺陷窗口 → 非被重置
        todo.push({ id: r.id, patch: { status_since: r.date } }); // 恢复按购入日起算
      }
    }
    let n = 0;
    for (const u of todo) {
      const ok = await Store.update('records', u.id, u.patch);
      if (ok !== false) {
        const rec = this.state.records.find(x => x.id === u.id);
        if (rec) Object.assign(rec, u.patch);
        n++;
      }
    }
    return n;
  },
  /* 已陪伴天数 + 每日成本（按当前状态计算）：
   *  使用中 / 闲置中：从状态起始日(status_since)起算，每日成本 = 金额 / 天数，实时累计（季节自动切换不重置）
   *  未使用：不显示已陪伴，每日成本占位「-」
   *  已弃用 / 已磬用：显示定格快照（status_since 内冻结的天数 + 每日成本），数字永久不再变动、也不清零 */
  wishDaysCost(r) {
    const key = this.wishStatusOf(r).key;
    const amount = Number(r.amount) || 0;
    if (key === '未使用') return { days: 0, showDays: false, costText: '-' };
    const fz = parseWishSince(r.status_since);
    if (key === '已弃用' || key === '已磬用') {
      if (fz.snap) {
        return { days: fz.days, showDays: true, costText: fz.cost == null ? '-' : Number(fz.cost).toFixed(2) };
      }
      // 旧数据未冻结：按「购入日 → 弃用日」回退估算（自愈补写快照后即真正冻结）
      const end = fz.date || todayStr();
      const days = daysBetween(r.date || end, end);
      const cost = days > 0 ? amount / days : NaN;
      return { days, showDays: true, costText: isFinite(cost) ? cost.toFixed(2) : '-' };
    }
    const since = fz.date || r.date;
    const days = daysBetween(since, null);
    const cost = days > 0 ? amount / days : NaN; // 使用中 / 闲置中
    return { days, showDays: true, costText: isFinite(cost) ? cost.toFixed(2) : '-' };
  },
  /* 卡片标签区 HTML（与 wish-tags 局部刷新共用） */
  wishTagsHTML(tags) {
    return tags && tags.length
      ? tags.map(t => '<span class="wtag" title="' + esc(t) + '">' + this.tagEmoHTML(t) + esc(goodsTagShort(t)) + '</span>').join('')
      : '<span class="wtag none">未贴标签</span>';
  },
  /* 卡片 meta 区 HTML（购买日期 + 已陪伴 + 每日成本；状态切换后局部刷新共用） */
  wishMetaHTML(r) {
    const dc = this.wishDaysCost(r);
    return `
          <div class="wm-row wm-date"><span class="wm-item"><span class="wm-lab">购买日期</span><span class="wm-val"><b class="wm-dim">${r.date}${r.purchase_platform ? ' ' + esc(r.purchase_platform) : ''}</b></span></span></div>
          <div class="wm-row wm-duo">
            ${dc.showDays ? '<span class="wm-item"><span class="wm-lab">已陪伴</span><span class="wm-val"><b class="wm-badge wm-purple">' + dc.days + '</b><span class="wm-unit">天</span></span></span>' : ''}
            <span class="wm-item"><span class="wm-lab">每日</span><span class="wm-val"><b class="wm-badge wm-blue">${dc.costText}</b>${dc.costText === '-' ? '' : '<span class="wm-unit">元</span>'}</span></span>
          </div>
        `;
  },
  /* 分类导航计数刷新（增删标签后大类/小类 chip 数字同步） */
  updateWishTagCounts() {
    const all = this.recsOf(this.state.currentLedgerId).filter(r => r.favorite);
    const counts = {};
    all.forEach(r => recTags(r).forEach(t => { counts[t] = (counts[t] || 0) + 1; }));
    const catCount = name => GOODS_TAG_GROUPS.filter(g => g.name === name).reduce((n, g) =>
      n + (g.subs.length ? g.subs.map(s => g.name + '-' + s) : [g.name]).reduce((m, t) => m + (counts[t] || 0), 0), 0);
    document.querySelectorAll('#w-cats .wc-chip[data-cat]').forEach(ch => {
      const b = ch.querySelector('b');
      if (!b) return;
      const cat = ch.dataset.cat;
      b.textContent = cat ? (catCount(cat) || 0) : all.length;
    });
    document.querySelectorAll('#w-cats .wc-sub[data-tag]').forEach(ch => {
      const b = ch.querySelector('b');
      if (b) b.textContent = counts[ch.dataset.tag] || 0;
    });
  },
  /* 标签菜单：复用记账弹窗的标签多选面板，勾选即存 */
  openWishTagPop(rid, anchor) {
    this.closeWishPop();
    const rec = this.state.records.find(r => r.id === rid);
    if (!rec) return;
    const cur = recTags(rec);
    const pop = document.createElement('div');
    pop.className = 'wish-pop';
    pop.id = 'wish-pop';
    pop.innerHTML = '<div class="wp-title">标签（可多选）</div><div class="tag-picker">' + this.goodsTagPickerHTML() + '</div>';
    document.body.appendChild(pop);
    this._placeWishPop(pop, anchor);
    pop.querySelectorAll('.tag-opt input').forEach(i => { i.checked = cur.includes(i.value); });
    pop.addEventListener('change', async e => {
      const t = e.target.value;
      if (!t) return;
      const next = e.target.checked ? normGoodsTags([...cur, t]) : cur.filter(x => x !== t);
      if (Store.missingCol('records', 'tags')) { this.toast('标签列缺失：请先到设置页补一次建表 SQL'); return; }
      const ok = await Store.update('records', rid, { tags: next });
      if (ok === false) { this.toast('标签保存失败，请重试'); return; }
      rec.tags = next;
      cur.length = 0; cur.push(...next);
      const card = document.querySelector('.wish-card[data-wid="' + rid + '"]');
      if (card) card.querySelector('.wish-tags').innerHTML = this.wishTagsHTML(next);
      this.updateWishTagCounts();
    });
    this._bindWishPopOut(pop, anchor);
  },
  /* 状态菜单：四选一，选中即存并更新卡片 */
  openWishStatusPop(rid, anchor) {
    this.closeWishPop();
    const rec = this.state.records.find(r => r.id === rid);
    if (!rec) return;
    const cur = this.wishStatusOf(rec);
    const pop = document.createElement('div');
    pop.className = 'wish-pop';
    pop.id = 'wish-pop';
    pop.innerHTML = '<div class="wp-title">状态</div><div class="wp-opts">' + WISH_STATUS_LIST.map(x =>
      '<button type="button" class="wp-st st-' + x.cls + (x.key === cur.key ? ' on' : '') + '" data-st="' + esc(x.key) + '"><i></i>' + esc(x.key) + '</button>').join('') + '</div>';
    document.body.appendChild(pop);
    this._placeWishPop(pop, anchor);
    pop.querySelectorAll('[data-st]').forEach(b => {
      b.onclick = async () => {
        const label = b.dataset.st;
        if (Store.missingCol('records', 'status')) { this.toast('请先到设置页补一次建表 SQL（补 status 列）'); return; }
        const ACTIVE = ['使用中', '闲置中'], FROZEN = ['已弃用', '已磬用'];
        const curKey = cur.key;                    // 老数据 status 为空时按 favorite 推导
        const wasActive = ACTIVE.includes(curKey);
        const wasFrozen = FROZEN.includes(curKey);
        const fz = parseWishSince(rec.status_since);
        let status_since = rec.status_since || '';
        const patch = { status: label };
        if (ACTIVE.includes(label)) {
          // 使用中 / 闲置中：原本就在用则沿用起始日（天数连续累积，不重置为 1 天）；从其它状态转入则今天重新起算
          if (!wasActive) status_since = todayStr();
          patch.status_since = status_since;
        } else if (label === '未使用') {
          status_since = '';                         // 未使用：清空已陪伴天数、每日成本占位「-」
          patch.status_since = '';
        } else if (FROZEN.includes(label)) {
          if (wasFrozen && fz.snap) {
            status_since = rec.status_since;         // 已弃用 ↔ 已磬用：保留原定格快照，数值不变
          } else {
            // 变为已弃用 / 已磬用的当天：定格「当天的已陪伴天数 + 每日成本」，此后不再随日期 / 金额变化
            const end = (wasFrozen && fz.date) ? fz.date : todayStr();  // 已是冻结态但缺快照 → 沿用原弃用日
            const base = (wasActive && fz.date && !this.isSinceClobbered(rec, fz.date)) ? fz.date : (rec.date || end);
            const d = daysBetween(base, end);
            const c = d > 0 ? (Number(rec.amount) || 0) / d : NaN;
            status_since = fmtWishSince(end, d, isFinite(c) ? c : null);
          }
          patch.status_since = status_since;
        }
        const ok = await Store.update('records', rid, patch);
        if (ok === false) { this.toast('状态保存失败，请重试'); return; }
        rec.status = label;
        rec.status_since = status_since;
        this.addSeasonLock(rid); // 手动改状态 → 永久锁定，季节自动切换不再动它
        const st = this.wishStatusOf(rec);
        const card = document.querySelector('.wish-card[data-wid="' + rid + '"]');
        if (card) {
          const btn = card.querySelector('[data-act="status"]');
          if (btn) { btn.textContent = st.key; btn.className = 'wst st-' + st.cls; }
          const meta = card.querySelector('.wish-meta');
          if (meta) meta.innerHTML = this.wishMetaHTML(rec); // 状态变更后已陪伴/每日成本立即刷新
        }
        this.closeWishPop();
      };
    });
    this._bindWishPopOut(pop, anchor);
  },
  _placeWishPop(pop, anchor) {
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 8)) + 'px';
    pop.style.top = Math.min(r.bottom + 6, Math.max(8, window.innerHeight - ph - 10)) + 'px';
  },
  /* 小类总结浮层：优先放方块右侧，右侧放不下放左侧，避免盖住方块本身 */
  _placeSubPop(pop, anchor) {
    const gap = 12, pad = 8;
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    const vw = window.innerWidth, vh = window.innerHeight;
    let left = null, top = null;
    if (r.right + gap + pw + pad <= vw) left = r.right + gap;
    else if (r.left - gap - pw - pad >= 0) left = r.left - gap - pw;
    if (left !== null) {
      top = r.top + r.height / 2 - ph / 2;
    } else {
      left = Math.max(pad, Math.min(r.left, vw - pw - pad));
      top = r.top - gap - ph >= pad ? r.top - gap - ph : r.bottom + gap;
    }
    pop.style.left = Math.round(Math.max(pad, Math.min(left, vw - pw - pad))) + 'px';
    pop.style.top = Math.round(Math.max(pad, Math.min(top, vh - ph - pad))) + 'px';
  },
  _bindWishPopOut(pop, anchor) {
    this._wpOut = e => { if (!pop.contains(e.target) && !anchor.contains(e.target)) this.closeWishPop(); };
    this._wpKey = e => { if (e.key === 'Escape') this.closeWishPop(); };
    setTimeout(() => {
      document.addEventListener('mousedown', this._wpOut, true);
      document.addEventListener('keydown', this._wpKey, true);
    }, 0);
  },
  closeWishPop() {
    const p = document.getElementById('wish-pop');
    if (p) p.remove();
    if (this._wpOut) { document.removeEventListener('mousedown', this._wpOut, true); this._wpOut = null; }
    if (this._wpKey) { document.removeEventListener('keydown', this._wpKey, true); this._wpKey = null; }
  },

  /* ---------- 视图：统计 ---------- */
  _shiftMonth(ym, delta) {
    const [y, m] = String(ym).split('-').map(Number);
    const d = new Date(y, (m - 1) + delta, 1);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  },
  _monthLabel(ym) {
    const [y, m] = String(ym).split('-').map(Number);
    return y + '年' + m + '月';
  },
  /* 顶部筛选条：Tab + 账本范围 + 周期（账户盘点 Tab 只保留范围） */
  _statsFilterHTML(tabs) {
    const st = this.state.stats;
    const nowYear = new Date().getFullYear();
    if (st.period === 'month') {
      const my = Number(String(st.month || '').slice(0, 4));
      if (my) st.year = String(my);
    }
    const year = Number(st.year) || nowYear;
    const activeMonth = st.period === 'month' ? Number(String(st.month || '').slice(5, 7)) : 0;
    const canNext = year < nowYear;
    const monthTabs = Array.from({ length: 12 }, (_, i) =>
      `<button type="button" class="stats-ptab${activeMonth === i + 1 ? ' on' : ''}" data-pmonth="${i + 1}">${i + 1}月</button>`).join('');
    return `<div class="card stats-toolbar">
      <div class="stats-toolbar-top">${tabs}</div>
      <div class="filter-bar stats-filters">
        <div class="field"><label>账本范围</label>
          <select id="st-scope">
            <option value="ledger" ${st.scope === 'ledger' ? 'selected' : ''}>当前账本</option>
            <option value="all" ${st.scope === 'all' ? 'selected' : ''}>全部账本</option>
          </select>
        </div>
      </div>
      ${st.tab === 'analysis' ? `<div class="stats-period-row">
        <div class="stats-ptabs">
          <button type="button" class="stats-ptab${st.period === 'year' ? ' on' : ''}" data-pyear-view="1">全年</button>
          ${monthTabs}
        </div>
        <div class="stats-year-nav">
          <button type="button" data-pynav="-1" title="上一年">‹</button>
          <b>${year}</b>
          <button type="button" data-pynav="1" title="下一年" ${canNext ? '' : 'disabled'}>›</button>
        </div>
      </div>` : ''}
    </div>`;
  },
  _bindStatsFilters(el) {
    const st = this.state.stats;
    const nowYear = new Date().getFullYear();
    el.querySelectorAll('[data-sttab]').forEach(b => {
      b.onclick = () => {
        this._flushReviewSave();
        st.tab = b.dataset.sttab;
        st.openCat = null;
        this.closeWishPop();
        this.renderStats();
      };
    });
    const sc = el.querySelector('#st-scope');
    if (sc) sc.onchange = e => { st.scope = e.target.value; this.renderStats(); };
    el.querySelectorAll('[data-pyear-view]').forEach(b => {
      b.onclick = () => {
        this._flushReviewSave();
        st.period = 'year';
        st.year = String(st.year || nowYear);
        this.renderStats();
      };
    });
    el.querySelectorAll('[data-pmonth]').forEach(b => {
      b.onclick = () => {
        this._flushReviewSave();
        const m = String(Number(b.dataset.pmonth)).padStart(2, '0');
        st.period = 'month';
        st.month = (st.year || String(nowYear)) + '-' + m;
        this.renderStats();
      };
    });
    el.querySelectorAll('[data-pynav]').forEach(b => {
      b.onclick = () => {
        this._flushReviewSave();
        const dir = Number(b.dataset.pynav);
        const cur = Number(st.year) || nowYear;
        const y = Math.max(2000, Math.min(nowYear, cur + dir));
        if (y === cur) return;
        st.year = String(y);
        if (st.period === 'month') {
          const m = String(st.month || '').slice(5, 7) || '01';
          st.month = y + '-' + m;
        }
        this.renderStats();
      };
    });
  },

  renderStats() {
    const el = document.getElementById('view-stats');
    const st = this.state.stats;
    if (!st.tab) st.tab = 'analysis';
    this._flushReviewSave();
    this._cleanupReviewUI();
    const scopeLedgerId = st.scope === 'all' ? null : this.state.currentLedgerId;
    const recs = this.state.records.filter(r => (!scopeLedgerId || r.ledger_id === scopeLedgerId));
    const kindOfRec = r => r.kind || (scopeLedgerId ? this.kindOf(scopeLedgerId, r.category) : (this.catByName(r.ledger_id, r.category) || {}).kind || 'expense');

    const tabs = `<div class="seg stats-tabseg">
      <button type="button" data-sttab="analysis" class="${st.tab === 'analysis' ? 'on' : ''}">收支分析</button>
      <button type="button" data-sttab="acct" class="${st.tab === 'acct' ? 'on' : ''}">账户盘点</button>
    </div>`;

    if (st.tab === 'acct') {
      el.innerHTML = this.pageHeadHTML('stats') + this._statsFilterHTML(tabs) + this._acctViewHTML();
      this._bindStatsFilters(el);
      this._bindAcct(el);
      this.enhanceSelects(el);
      return;
    }

    const period = st.period === 'month' ? st.month : st.year;
    const inPeriod = recs.filter(r => st.period === 'month' ? monthOf(r.date) === period : yearOf(r.date) === period);
    const prevPeriod = st.period === 'month' ? this._shiftMonth(st.month, -1) : String(Number(st.year) - 1);
    const inPrev = recs.filter(r => st.period === 'month' ? monthOf(r.date) === prevPeriod : yearOf(r.date) === prevPeriod);

    let income = 0, expense = 0;
    inPeriod.forEach(r => { const v = Number(r.amount) || 0; if (kindOfRec(r) === 'income') income += v; else expense += v; });
    const expenseRecs = inPeriod.filter(r => kindOfRec(r) !== 'income');
    const prevExpenseRecs = inPrev.filter(r => kindOfRec(r) !== 'income');

    // 分类占比
    const byCat = {};
    inPeriod.filter(r => kindOfRec(r) === st.pie).forEach(r => {
      byCat[r.category] = (byCat[r.category] || 0) + (Number(r.amount) || 0);
    });
    const pieItems = Object.entries(byCat).sort((a, b) => b[1] - a[1])
      .map(([label, value], i) => ({ label, value, color: PALETTE[i % PALETTE.length] }));
    const pieTotal = pieItems.reduce((s, i) => s + i.value, 0);

    // 趋势
    let labels = [], incSeries = [], expSeries = [];
    if (st.period === 'month') {
      const [y, m] = st.month.split('-').map(Number);
      const days = new Date(y, m, 0).getDate();
      for (let d = 1; d <= days; d++) labels.push(m + '/' + d);
      incSeries = new Array(days).fill(0); expSeries = new Array(days).fill(0);
      inPeriod.forEach(r => {
        const d = parseInt(r.date.slice(8), 10) - 1;
        const v = Number(r.amount) || 0;
        if (kindOfRec(r) === 'income') incSeries[d] += v; else expSeries[d] += v;
      });
    } else {
      labels = Array.from({ length: 12 }, (_, i) => (i + 1) + '月');
      incSeries = new Array(12).fill(0); expSeries = new Array(12).fill(0);
      inPeriod.forEach(r => {
        const m = parseInt(r.date.slice(5, 7), 10) - 1;
        const v = Number(r.amount) || 0;
        if (kindOfRec(r) === 'income') incSeries[m] += v; else expSeries[m] += v;
      });
    }

    // 大类 / 小类支出（按金额从高到低）
    const catMap = {};
    const ensureCat = name => catMap[name] || (catMap[name] = { name, amount: 0, prev: 0, subs: {} });
    const ensureSub = (c, name) => c.subs[name] || (c.subs[name] = { name, amount: 0, prev: 0 });
    expenseRecs.forEach(r => {
      const v = Number(r.amount) || 0;
      const c = ensureCat(r.category || '未分类');
      c.amount += v;
      ensureSub(c, r.sub || '其他').amount += v;
    });
    prevExpenseRecs.forEach(r => {
      const v = Number(r.amount) || 0;
      const c = ensureCat(r.category || '未分类');
      c.prev += v;
      ensureSub(c, r.sub || '其他').prev += v;
    });
    const cats = Object.values(catMap)
      .map(c => ({ ...c, emoji: catEmoji(c.name), subs: Object.values(c.subs).filter(s => s.amount > 0 || s.prev > 0).sort((a, b) => b.amount - a.amount) }))
      .filter(c => c.amount > 0 || c.prev > 0)
      .sort((a, b) => b.amount - a.amount);
    const maxCat = (cats[0] && cats[0].amount) || 1;

    const isMonth = st.period === 'month';
    const hasPrev = inPrev.length > 0;
    const periodTitle = isMonth ? this._monthLabel(st.month) : st.year + '年';

    const openCat = st.openCat === null ? ((cats[0] && cats[0].name) || '') : st.openCat;

    el.innerHTML = this.pageHeadHTML('stats') + this._statsFilterHTML(tabs) + `
      <div class="grid grid-4 stats-kpis">
        <div class="stat-card"><div class="stat-label">${st.period === 'month' ? '本月' : '本年'}总收入</div><div class="stat-value income">${fmtMoney(income)}</div></div>
        <div class="stat-card"><div class="stat-label">${st.period === 'month' ? '本月' : '本年'}总支出</div><div class="stat-value expense">${fmtMoney(expense)}</div></div>
        <div class="stat-card"><div class="stat-label">结余</div><div class="stat-value" style="color:${income - expense >= 0 ? 'var(--purple)' : 'var(--danger)'}">${fmtMoney(income - expense)}</div></div>
        <div class="stat-card"><div class="stat-label">记录数</div><div class="stat-value">${inPeriod.length}</div></div>
      </div>

      ${this._reviewBoardHTML(st, expenseRecs, periodTitle)}

      <div class="stats-layout">
        <aside class="stats-charts">
          <div class="card">
            <div class="card-head">
              <div><div class="card-title">分类占比</div><div class="card-sub">${st.pie === 'expense' ? '支出' : '收入'}按大类划分</div></div>
              <select id="st-pie" class="stats-mini-select">
                <option value="expense" ${st.pie === 'expense' ? 'selected' : ''}>支出</option>
                <option value="income" ${st.pie === 'income' ? 'selected' : ''}>收入</option>
              </select>
            </div>
            <div class="chart-box chart-box-sm"><canvas id="pie-canvas" height="190"></canvas></div>
            <div class="chart-legend chart-legend-sm">
              ${pieItems.map(i => '<button type="button" class="legend-item legend-click" data-legend-cat="' + esc(i.label) + '" data-kind="' + st.pie + '" title="查看明细"><span class="legend-dot" style="background:' + i.color + '"></span>' + esc(i.label) + ' <span class="val">' + fmtMoney(i.value, { plain: true }) + '</span></button>').join('') || '<span class="chart-empty">暂无数据</span>'}
            </div>
          </div>
          <div class="card">
            <div class="card-head">
              <div><div class="card-title">收支趋势</div><div class="card-sub">${st.period === 'month' ? '按日' : '按月'}对比</div></div>
            </div>
            <div class="chart-box chart-box-sm"><canvas id="line-canvas" height="180"></canvas></div>
            <div class="chart-legend chart-legend-sm">
              <div class="legend-item"><span class="legend-dot" style="background:#7C8C72"></span>收入</div>
              <div class="legend-item"><span class="legend-dot" style="background:#A5824C"></span>支出</div>
            </div>
          </div>
        </aside>

        <div class="stats-main">
          <div class="card">
            <div class="card-head">
              <div><div class="card-title">大类支出排行</div><div class="card-sub">按金额从高到低 · 点击大类展开小类，悬停小类看总结</div></div>
            </div>
            <div class="cat-list">
              ${cats.map(c => {
                const share = expense ? (c.amount / expense * 100) : 0;
                const delta = c.amount - c.prev;
                const isOpen = openCat === c.name;
                return `<div class="cat-item ${isOpen ? 'open' : ''}">
                  <button type="button" class="cat-row" data-cat-toggle="${esc(c.name)}" aria-expanded="${isOpen}">
                    <span class="cat-emoji">${c.emoji}</span>
                    <span class="cat-main">
                      <span class="cat-name-line"><b>${esc(c.name)}</b><span class="cat-share">${share.toFixed(1)}%</span></span>
                      <span class="cat-bar"><i style="width:${Math.max(2, c.amount / maxCat * 100)}%"></i></span>
                    </span>
                    <span class="cat-right">
                      <b class="cat-amount">${fmtMoney(c.amount, { plain: true })}</b>
                      <span class="cat-delta ${delta > 0 ? 'up' : delta < 0 ? 'down' : ''}">${hasPrev ? (Math.abs(delta) < 0.005 ? '—' : (delta >= 0 ? '+' : '-') + fmtMoney(Math.abs(delta), { plain: true })) : '—'}</span>
                    </span>
                    <svg class="cat-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
                  </button>
                  <div class="cat-subs" ${isOpen ? '' : 'hidden'}>
                    ${c.subs.map(s => `<button type="button" class="sub-tile" data-cat="${esc(c.name)}" data-sub="${esc(s.name)}" title="点击查看账单明细">
                      <span class="st-name">${subEmoji(s.name) || c.emoji} ${esc(s.name)}</span>
                      <b class="st-amt">${fmtMoney(s.amount, { plain: true })}</b>
                      <span class="st-share">占本类 ${c.amount ? (s.amount / c.amount * 100).toFixed(0) : 0}%${hasPrev && s.prev ? ' · 较上期 ' + (s.amount - s.prev >= 0 ? '+' : '-') + fmtMoney(Math.abs(s.amount - s.prev), { plain: true }) : ''}</span>
                    </button>`).join('') || '<div class="cat-empty">该大类下暂无小类支出</div>'}
                  </div>
                </div>`;
              }).join('') || '<div class="empty"><p>本期暂无支出记录</p></div>'}
            </div>
          </div>
        </div>
      </div>`;

    // 绑定
    this._bindStatsFilters(el);
    this._bindReviewBoard(el, expenseRecs);
    el.querySelector('#st-pie').onchange = e => { st.pie = e.target.value; this.renderStats(); };
    el.querySelectorAll('[data-cat-toggle]').forEach(b => {
      b.onclick = () => {
        const n = b.dataset.catToggle;
        st.openCat = (openCat === n ? '' : n);
        this.renderStats();
      };
    });
    el.querySelectorAll('.sub-tile').forEach(t => {
      const cat = t.dataset.cat, sub = t.dataset.sub;
      const show = () => this.openSubPop(cat, sub, t);
      t.addEventListener('mouseenter', show);
      t.addEventListener('focus', show);
      t.addEventListener('mouseleave', () => this.closeWishPop());
      t.addEventListener('blur', () => this.closeWishPop());
      t.addEventListener('click', () => { this.closeWishPop(); this.openCatDrill(cat, sub); });
    });
    el.querySelectorAll('[data-legend-cat]').forEach(b => {
      b.onclick = () => this.openCatDrill(b.dataset.legendCat, '', b.dataset.kind);
    });

    Charts.donut(el.querySelector('#pie-canvas'), pieItems, { label: '合计', value: fmtMoney(pieTotal, { plain: true }) });
    Charts.line(el.querySelector('#line-canvas'), labels, [
      { name: '收入', color: '#7C8C72', data: incSeries },
      { name: '支出', color: '#A5824C', data: expSeries }
    ]);
    this.enhanceSelects(el);
  },

  /* 分类下钻：弹窗列出该大类 / 小类在本期的账单 */
  openCatDrill(cat, sub, kind) {
    const st = this.state.stats;
    const lid = st.scope === 'all' ? null : this.state.currentLedgerId;
    const kindOfRec = r => r.kind || (lid ? this.kindOf(lid, r.category) : (this.catByName(r.ledger_id, r.category) || {}).kind || 'expense');
    const period = st.period === 'month' ? st.month : st.year;
    const rows = this.state.records.filter(r => {
      if (lid && r.ledger_id !== lid) return false;
      if (st.period === 'month' ? monthOf(r.date) !== period : yearOf(r.date) !== period) return false;
      if (kind && kindOfRec(r) !== kind) return false;
      if (cat && r.category !== cat) return false;
      if (sub && (r.sub || '') !== sub) return false;
      return true;
    }).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const total = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    const title = sub ? cat + ' · ' + sub : cat;
    const m = this.openModal(`
      <div class="modal-title">${catEmoji(cat)} ${esc(title)}<button class="icon-btn" style="display:flex" data-close>✕</button></div>
      <div class="drill-sum"><span>${st.period === 'month' ? this._monthLabel(st.month) : st.year + '年'} · ${rows.length} 笔</span><b>${fmtMoney(total)}</b></div>
      <div class="drill-list">
        ${rows.map(r => `<button type="button" class="drill-row" data-rid="${r.id}" data-lid="${r.ledger_id}">
          <span class="drill-date">${esc((r.date || '').slice(5))}</span>
          <span class="drill-main"><b>${esc(r.sub || r.category || '未分类')}</b><em>${esc(r.note || r.remark || '')}</em></span>
          <span class="drill-amt">${fmtMoney(r.amount)}</span>
        </button>`).join('') || '<div class="empty"><p>该分类本期暂无账单</p></div>'}
      </div>
      <p class="drill-tip">点击任意一笔可打开编辑</p>
    `, true);
    m.querySelectorAll('.drill-row').forEach(b => {
      b.onclick = () => {
        const rid = b.dataset.rid, lid2 = b.dataset.lid;
        this.closeModal();
        this.openRecordEditor(rid, lid2);
      };
    });
  },

  /* 小类悬停总结：本期 / 上期 / 近 6 月平均 + TOP10 金额 */
  openSubPop(cat, sub, anchor) {
    this.closeWishPop();
    const st = this.state.stats;
    const lid = st.scope === 'all' ? null : this.state.currentLedgerId;
    const kindOfRec = r => r.kind || (lid ? this.kindOf(lid, r.category) : (this.catByName(r.ledger_id, r.category) || {}).kind || 'expense');
    const all = this.state.records.filter(r => (!lid || r.ledger_id === lid) && kindOfRec(r) !== 'income' && r.category === cat && (r.sub || '') === (sub || ''));
    const inCur = r => st.period === 'month' ? monthOf(r.date) === st.month : yearOf(r.date) === st.year;
    const prevKey = st.period === 'month' ? this._shiftMonth(st.month, -1) : String(Number(st.year) - 1);
    const inPrev = r => st.period === 'month' ? monthOf(r.date) === prevKey : yearOf(r.date) === prevKey;
    const sum = arr => arr.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    const curTotal = sum(all.filter(inCur));
    const prevTotal = sum(all.filter(inPrev));
    const periodRecs = all.filter(inCur);
    // 近 6 月平均：以当前选择的期间为终点往前推 6 个月
    const avgEnd = st.period === 'month' ? st.month : st.year + '-12';
    let avgSum = 0;
    for (let i = 0; i < 6; i++) {
      const m = this._shiftMonth(avgEnd, -i);
      avgSum += sum(all.filter(r => monthOf(r.date) === m));
    }
    const top = periodRecs.slice().sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0)).slice(0, 10);
    const periodWord = st.period === 'month' ? '本月' : '本年';
    const pop = document.createElement('div');
    pop.className = 'wish-pop sub-pop';
    pop.id = 'wish-pop';
    pop.innerHTML = `
      <div class="sp-head">${subEmoji(sub) || catEmoji(cat)} ${esc(sub || cat)}</div>
      <div class="sp-kpis">
        <div><span>${st.period === 'month' ? '本月' : '本年'}</span><b>${fmtMoney(curTotal)}</b></div>
        <div><span>${st.period === 'month' ? '上月' : '上年'}</span><b>${fmtMoney(prevTotal)}</b></div>
        <div><span>近6月平均</span><b>${fmtMoney(avgSum / 6)}</b></div>
      </div>
      <div class="sp-sub">TOP10 金额 · ${periodWord}</div>
      <div class="sp-top">
        ${top.map(r => `<div class="sp-row"><span class="sp-date">${esc((r.date || '').slice(5))}</span><span class="sp-note">${esc(r.note || r.remark || '')}</span><b>${fmtMoney(r.amount, { plain: true })}</b></div>`).join('') || `<div class="sp-empty">${periodWord}暂无记录</div>`}
      </div>`;
    document.body.appendChild(pop);
    this._placeSubPop(pop, anchor);
  },

  /* ---------- 统计复盘白板 ---------- */
  _reviewKeyOf(st) { return st.period === 'month' ? st.month : st.year; },
  _reviewOf(st) {
    const key = this._reviewKeyOf(st);
    return (this.state.reviews || []).find(r => r.period_type === st.period && r.period === key) || null;
  },
  _reviewHighlights(review) {
    const h = (review && review.highlights) || {};
    return {
      satisfied: Array.isArray(h.satisfied) ? h.satisfied : [],
      unsatisfied: Array.isArray(h.unsatisfied) ? h.unsatisfied : []
    };
  },
  _reviewSnap(r) {
    return {
      id: r.id,
      category: r.category || '',
      sub: r.sub || '',
      amount: Number(r.amount) || 0,
      date: r.date || '',
      note: r.note || r.remark || ''
    };
  },
  _reviewMentionHTML(snap) {
    const label = '【' + (snap.category || '未分类') + (snap.sub ? ' · ' + snap.sub : '') + ' ¥' + fmtMoney(snap.amount, { plain: true }) + '】';
    return '<span class="review-mention">' + esc(label) + '</span>&nbsp;';
  },
  _reviewHighlightGroupsHTML(hi) {
    const chip = (x, cls) => `<button type="button" class="re-chip ${cls}" data-re-chip="${esc(x.id)}" title="插入到正文">${esc(x.sub || x.category || '未分类')}<b>¥${fmtMoney(x.amount, { plain: true })}</b><em>＋</em></button>`;
    return `<div class="re-hl-group"><div class="re-hl-title">👍 满意支出</div><div class="re-chips">${hi.satisfied.map(x => chip(x, 'sat')).join('') || '<span class="re-hl-empty">点右侧 👍 选几条</span>'}</div></div>
      <div class="re-hl-group"><div class="re-hl-title">👎 不满意支出</div><div class="re-chips">${hi.unsatisfied.map(x => chip(x, 'uns')).join('') || '<span class="re-hl-empty">点右侧 👎 选几条</span>'}</div></div>`;
  },
  _reviewEvidenceRowHTML(r, hi) {
    const snap = this._reviewSnap(r);
    const sat = hi.satisfied.some(x => x.id === r.id);
    const uns = hi.unsatisfied.some(x => x.id === r.id);
    const search = (snap.category + ' ' + snap.sub + ' ' + snap.note + ' ' + snap.date).toLowerCase();
    return `<div class="re-item" data-re-id="${esc(r.id)}" data-search="${esc(search)}">
      <div class="re-item-main">
        <span class="re-date">${esc(String(snap.date || '').slice(5))}</span>
        <span class="re-title">${catEmoji(snap.category)} ${esc(snap.sub || snap.category || '未分类')}</span>
        ${snap.note ? `<span class="re-note">${esc(snap.note)}</span>` : ''}
      </div>
      <b class="re-amt">¥${fmtMoney(snap.amount, { plain: true })}</b>
      <div class="re-acts">
        <button type="button" class="re-act" data-re-insert="${esc(r.id)}" title="插入到正文">＋</button>
        <button type="button" class="re-act mark${sat ? ' on' : ''}" data-re-mark="satisfied" data-re-id="${esc(r.id)}" title="标记为满意的支出">👍</button>
        <button type="button" class="re-act mark${uns ? ' on' : ''}" data-re-mark="unsatisfied" data-re-id="${esc(r.id)}" title="标记为不满意的支出">👎</button>
      </div>
    </div>`;
  },
  _reviewToolbarHTML() {
    const b = (cmd, label, title) => `<button type="button" class="rt-btn" data-rcmd="${cmd}" title="${title}">${label}</button>`;
    const svg = inner => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
    const ico = (cmd, inner, title) => `<button type="button" class="rt-btn" data-rcmd="${cmd}" title="${title}">${svg(inner)}</button>`;
    const sizes = [12, 14, 16, 18, 20, 24];
    const colors = ['#3F3A33', '#8A6230', '#B08D57', '#C0553B', '#5C7050', '#3E6B8A', '#7A6E8A', '#8C8C8C'];
    return `<div class="review-toolbar">
      ${b('bold', '<b>B</b>', '加粗')}
      ${b('italic', '<i>I</i>', '斜体')}
      ${b('underline', '<u>U</u>', '下划线')}
      ${b('strikeThrough', '<s>S</s>', '删除线')}
      <span class="rt-sep"></span>
      <button type="button" class="rt-btn" data-rblock="h1" title="标题 1"><b>H1</b></button>
      <button type="button" class="rt-btn" data-rblock="h2" title="标题 2"><b>H2</b></button>
      <button type="button" class="rt-btn" data-rblock="h3" title="标题 3"><b>H3</b></button>
      <button type="button" class="rt-btn" data-rblock="blockquote" title="引用">${svg('<path d="M7 7h4v5H8c0 2-1 3-3 3v-2c1 0 2-1 2-3H7zM15 7h4v5h-3c0 2-1 3-3 3v-2c1 0 2-1 2-3h-2z"/>')}</button>
      ${ico('insertUnorderedList', '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="5" cy="6" r="1.4" fill="currentColor" stroke="none"/><circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="5" cy="18" r="1.4" fill="currentColor" stroke="none"/>', '无序列表')}
      ${b('insertOrderedList', '1.', '有序列表')}
      ${ico('hiliteColor', '<path d="m8 15 7-9 4 3-7 9z"/><path d="M6 15h6v3H6z"/><path d="M4 21h10"/>', '高亮')}
      <span class="rt-sep"></span>
      <div class="rt-pop-wrap">
        <button type="button" class="rt-btn" data-rtoggle="size" title="字号">Aa</button>
        <div class="rt-pop" data-rpop="size">
          <div class="rt-size-grid">${sizes.map(s => `<button type="button" class="rt-size-opt" data-rsize="${s}px">${s}</button>`).join('')}</div>
        </div>
      </div>
      <div class="rt-pop-wrap">
        <button type="button" class="rt-btn rt-color-btn" data-rtoggle="color" title="文字颜色"><b>A</b><span class="rt-color-bar"></span></button>
        <div class="rt-pop" data-rpop="color">
          <div class="rt-colors">${colors.map(c => `<button type="button" class="rt-swatch" data-rcolor="${c}" title="${c}" style="background:${c}"></button>`).join('')}</div>
        </div>
      </div>
      <span class="rt-sep"></span>
      ${ico('undo', '<path d="M9 7 5 11l4 4"/><path d="M5 11h9a5 5 0 0 1 0 10h-2"/>', '撤销')}
      ${ico('redo', '<path d="m15 7 4 4-4 4"/><path d="M19 11h-9a5 5 0 0 0 0 10h2"/>', '重做')}
      <button type="button" class="rt-btn" data-rclear="1" title="清除格式">${svg('<path d="m7 16 7-7 4 4-7 7z"/><path d="M4 20h10"/>')}</button>
    </div>`;
  },
  _reviewBoardHTML(st, expenseRecs, periodTitle) {
    const isMonth = st.period === 'month';
    const review = this._reviewOf(st);
    const hi = this._reviewHighlights(review);
    const content = this._normalizeReviewHTML(review ? review.content : '');
    const sorted = expenseRecs.slice().sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0));
    const shown = sorted.slice(0, 120);
    const rows = shown.map(r => this._reviewEvidenceRowHTML(r, hi)).join('');
    return `<div class="card review-board" id="review-board">
      <div class="review-board-head">
        <div>
          <div class="card-title">📝 ${periodTitle} · ${isMonth ? '月度' : '年度'}复盘</div>
          <div class="card-sub">写下${isMonth ? '这个月' : '这一年'}的心得，从右侧插入支出作为证据 · 自动保存</div>
        </div>
        <span class="review-save-state" id="review-save-state">${review ? '已保存' : '未填写'}</span>
      </div>
      ${Store.reviewsMissing ? '<div class="review-missing">云端暂时无法保存复盘，内容已先保存在本浏览器，网络或表权限恢复后会自动补传。</div>' : ''}
      <div class="review-board-body">
        <div class="review-editor-wrap">
          <div class="review-editor notion-editor" id="review-editor" contenteditable="true" spellcheck="false" data-placeholder="${isMonth ? '写下这个月的消费心得，输入 / 打开块菜单…' : '写下这一年的消费心得，输入 / 打开块菜单…'}">${content}</div>
          <div class="review-editor-foot">输入 / 打开块菜单 · 选中文字设置格式 · 自动保存</div>
        </div>
        <aside class="review-evidence">
          <div class="re-head"><span>本期支出素材</span><em>${expenseRecs.length} 笔${sorted.length > shown.length ? ' · 按金额取前 ' + shown.length + ' 笔' : ''}</em></div>
          <input class="re-search" id="review-search" type="text" placeholder="搜索分类 / 备注…" autocomplete="off">
          <div class="re-highlights" id="review-highlights">${this._reviewHighlightGroupsHTML(hi)}</div>
          <div class="re-list" id="review-expense-list">${rows || '<div class="re-empty">本期暂无支出记录</div>'}</div>
        </aside>
      </div>
      <div class="rt-float" id="review-toolbar">${this._reviewToolbarHTML()}</div>
      <div class="rblock-gutter" id="rblock-gutter">
        <button type="button" data-rg-add title="在下方添加块">＋</button>
        <button type="button" data-rg-menu title="块类型">⋮</button>
      </div>
    </div>`;
  },
  _normalizeReviewHTML(html) {
    const box = document.createElement('div');
    box.innerHTML = this._sanitizeReviewHTML(html || '');
    if (box.querySelector(':scope > .rblock')) return box.innerHTML;
    const out = [];
    const push = (type, inner) => {
      const body = inner && inner.trim() ? inner : '<br>';
      out.push(`<div class="rblock" data-type="${type}">${body}</div>`);
    };
    [...box.childNodes].forEach(node => {
      if (node.nodeType === 3) { if (node.textContent.trim()) push('text', esc(node.textContent)); return; }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (tag === 'H1') push('h1', node.innerHTML);
      else if (tag === 'H2') push('h2', node.innerHTML);
      else if (tag === 'H3' || tag === 'H4') push('h3', node.innerHTML);
      else if (tag === 'BLOCKQUOTE') push('quote', node.innerHTML);
      else if (tag === 'UL') [...node.children].forEach(li => push('bullet', li.innerHTML));
      else if (tag === 'OL') [...node.children].forEach(li => push('number', li.innerHTML));
      else if (tag === 'DIV' || tag === 'P') push('text', node.innerHTML);
      else if (tag !== 'BR') push('text', node.outerHTML);
    });
    return out.join('') || '<div class="rblock" data-type="text"><br></div>';
  },
  _reviewNewBlock(type, html) {
    const d = document.createElement('div');
    d.className = 'rblock';
    d.dataset.type = type || 'text';
    d.innerHTML = html && html.trim() ? html : '<br>';
    return d;
  },
  _reviewBlockAtCaret(editor) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const node = sel.anchorNode;
    if (!node) return null;
    const el = node.nodeType === 1 ? node : node.parentElement;
    const block = el && el.closest ? el.closest('.rblock') : null;
    return block && editor.contains(block) ? block : null;
  },
  _reviewPlaceCaret(block, atEnd) {
    const r = document.createRange();
    r.selectNodeContents(block);
    r.collapse(!atEnd);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  },
  _reviewRenumber(editor) {
    let n = 0;
    [...editor.children].forEach(b => {
      if (!b.classList || !b.classList.contains('rblock')) return;
      if (b.dataset.type === 'number') { n++; b.dataset.num = String(n); }
      else n = 0;
    });
  },
  _reviewUpdateEmpty(editor) {
    const txt = (editor.textContent || '').replace(/\u200b/g, '').trim();
    editor.classList.toggle('is-empty', !txt);
  },
  _reviewEnsureBlocks(editor) {
    if (![...editor.children].some(el => el.classList.contains('rblock'))) {
      editor.innerHTML = '';
      editor.appendChild(this._reviewNewBlock('text'));
    }
    [...editor.childNodes].forEach(node => {
      if (node.nodeType === 1 && node.classList && node.classList.contains('rblock')) return;
      if (node.nodeType === 3 && !node.textContent.trim()) { node.remove(); return; }
      const b = this._reviewNewBlock('text');
      const next = node.nextSibling;
      b.appendChild(node);
      editor.insertBefore(b, next);
    });
    [...editor.children].forEach(b => {
      if (!b.innerHTML || !b.innerHTML.trim()) b.innerHTML = '<br>';
    });
    this._reviewRenumber(editor);
    this._reviewUpdateEmpty(editor);
  },
  _reviewSetBlockType(block, type) {
    block.dataset.type = type;
    if (type !== 'number') { delete block.dataset.num; }
  },
  _reviewSplitBlock(block, newType) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (!range.collapsed) range.deleteContents();
    const after = range.cloneRange();
    after.selectNodeContents(block);
    after.setStart(range.endContainer, range.endOffset);
    const frag = after.extractContents();
    const nb = this._reviewNewBlock(newType);
    nb.innerHTML = '';
    nb.appendChild(frag);
    if (!nb.innerHTML.trim()) nb.innerHTML = '<br>';
    if (!block.innerHTML.trim()) block.innerHTML = '<br>';
    block.after(nb);
    this._reviewPlaceCaret(nb, false);
  },
  _sanitizeReviewHTML(html) {
    const box = document.createElement('div');
    box.innerHTML = html || '';
    const allowed = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'BR', 'P', 'DIV', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'BLOCKQUOTE', 'MARK', 'SPAN']);
    const drop = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'IMG', 'VIDEO', 'AUDIO']);
    const walk = node => {
      [...node.children].forEach(el => {
        if (drop.has(el.tagName)) { el.remove(); return; }
        walk(el);
        if (!allowed.has(el.tagName)) { el.replaceWith(...el.childNodes); return; }
        [...el.attributes].forEach(a => {
          if (a.name === 'class' && el.tagName === 'DIV' && /(^|\s)rblock(\s|$)/.test(a.value)) {
            el.setAttribute('class', 'rblock');
            return;
          }
          if (a.name === 'data-type' && el.tagName === 'DIV' && ['text', 'h1', 'h2', 'h3', 'bullet', 'number', 'quote'].includes(a.value)) return;
          if (a.name === 'class' && el.tagName === 'SPAN' && /review-mention/.test(a.value)) return;
          if (a.name === 'style' && (el.tagName === 'SPAN' || el.tagName === 'MARK')) {
            const bg = el.style.backgroundColor, color = el.style.color, fs = el.style.fontSize;
            el.removeAttribute('style');
            if (bg && /^(rgb|#|hsl)/i.test(bg)) el.style.backgroundColor = bg;
            if (color && /^(rgb|#|hsl)/i.test(color)) el.style.color = color;
            if (fs && /^\d{1,3}(\.\d+)?(px|em|rem|%)$/i.test(fs)) el.style.fontSize = fs;
            return;
          }
          el.removeAttribute(a.name);
        });
      });
    };
    walk(box);
    return box.innerHTML;
  },
  _reviewMenuOptions() {
    return [
      { type: 'text', label: '正文', icon: 'T' },
      { type: 'h1', label: '标题 1', icon: 'H1' },
      { type: 'h2', label: '标题 2', icon: 'H2' },
      { type: 'h3', label: '标题 3', icon: 'H3' },
      { type: 'bullet', label: '无序列表', icon: '•' },
      { type: 'number', label: '有序列表', icon: '1.' },
      { type: 'quote', label: '引用', icon: '❝' }
    ];
  },
  _reviewRenderMenu() {
    const st = this._reviewMenuState, menu = this._reviewMenuEl;
    if (!st || !st.open || !menu || !st.block) return;
    const q = (st.query || '').trim().toLowerCase();
    const opts = this._reviewMenuOptions().filter(o => !q || o.label.toLowerCase().includes(q));
    st.options = opts;
    if (st.active >= opts.length) st.active = Math.max(0, opts.length - 1);
    menu.innerHTML = opts.length
      ? `<div class="rblock-menu-title">${st.mode === 'block' ? '转换为' : '插入块'}</div>` +
        opts.map((o, i) => `<button type="button" class="rblock-menu-item${i === st.active ? ' on' : ''}" data-rmenu-type="${o.type}"><span class="rm-ico">${o.icon}</span><span>${o.label}</span></button>`).join('')
      : '<div class="rblock-menu-empty">没有匹配的块</div>';
    menu.classList.add('show');
    const rect = st.block.getBoundingClientRect();
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    let left = rect.left + 8, top = rect.bottom + 6;
    if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 6);
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = Math.max(8, top) + 'px';
  },
  _reviewOpenMenu(block, mode) {
    const st = this._reviewMenuState;
    if (!st) return;
    st.open = true; st.mode = mode || 'slash'; st.block = block; st.query = ''; st.active = 0;
    this._reviewRenderMenu();
  },
  _reviewOpenSlash(block, query) {
    const st = this._reviewMenuState;
    if (!st) return;
    st.open = true; st.mode = 'slash'; st.block = block; st.query = query || ''; st.active = 0;
    this._reviewRenderMenu();
  },
  _reviewCloseMenu() {
    const st = this._reviewMenuState;
    if (st) { st.open = false; st.block = null; st.options = []; }
    if (this._reviewMenuEl) this._reviewMenuEl.classList.remove('show');
  },
  _reviewApplyMenu(type) {
    const st = this._reviewMenuState;
    if (!st || !st.open || !st.block) return;
    const block = st.block;
    if (st.mode === 'slash') block.innerHTML = '<br>';
    this._reviewSetBlockType(block, type);
    const editor = document.getElementById('review-editor');
    this._reviewCloseMenu();
    if (editor) {
      editor.focus();
      this._reviewPlaceCaret(block, true);
      this._reviewRenumber(editor);
      this._reviewUpdateEmpty(editor);
      this._reviewScheduleSave(editor);
    }
  },
  _reviewUpdateFloat() {
    const editor = document.getElementById('review-editor');
    const tb = document.getElementById('review-toolbar');
    if (!editor || !tb) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed || !editor.contains(sel.anchorNode)) {
      tb.classList.remove('show');
      return;
    }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) { tb.classList.remove('show'); return; }
    tb.classList.add('show');
    const w = tb.offsetWidth, h = tb.offsetHeight;
    let left = rect.left + rect.width / 2 - w / 2;
    let top = rect.top - h - 8;
    if (top < 8) top = rect.bottom + 8;
    left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
    top = Math.max(8, Math.min(window.innerHeight - h - 8, top));
    tb.style.left = left + 'px';
    tb.style.top = top + 'px';
    const inner = tb.querySelector('.review-toolbar');
    if (inner) inner.classList.toggle('pop-up', top + h > window.innerHeight - 210);
  },
  /* 离开白板：把绑定在 document/window 上的事件和浮动菜单一并清掉，避免重复绑定与内存泄漏 */
  _cleanupReviewUI() {
    if (this._reviewSelHandler) { document.removeEventListener('selectionchange', this._reviewSelHandler); this._reviewSelHandler = null; }
    if (this._reviewPopHandler) { document.removeEventListener('click', this._reviewPopHandler); this._reviewPopHandler = null; }
    if (this._reviewMenuDoc) { document.removeEventListener('click', this._reviewMenuDoc); this._reviewMenuDoc = null; }
    if (this._reviewFloatHandler) {
      window.removeEventListener('scroll', this._reviewFloatHandler, true);
      window.removeEventListener('resize', this._reviewFloatHandler);
      this._reviewFloatHandler = null;
    }
    if (this._reviewGutterScroll) { window.removeEventListener('scroll', this._reviewGutterScroll, true); this._reviewGutterScroll = null; }
    if (this._reviewMenuEl) { this._reviewMenuEl.remove(); this._reviewMenuEl = null; }
    this._reviewMenuState = null;
    clearTimeout(this._reviewTimer);
    this._reviewTimer = null;
  },

  _bindReviewBoard(el, expenseRecs) {
    const st = this.state.stats;
    this._reviewExpenses = expenseRecs || [];
    const review = this._reviewOf(st);
    const hi = this._reviewHighlights(review);
    this._reviewHighlightsState = hi;
    this._reviewDirty = false;
    const editor = el.querySelector('#review-editor');
    const toolbar = el.querySelector('#review-toolbar');
    if (!editor || !toolbar) return;
    this._cleanupReviewUI();

    this._reviewEnsureBlocks(editor);
    const menu = document.createElement('div');
    menu.className = 'rblock-menu';
    menu.id = 'rblock-menu';
    document.body.appendChild(menu);
    this._reviewMenuEl = menu;
    this._reviewMenuState = { open: false, mode: 'slash', block: null, query: '', active: 0, options: [] };
    menu.addEventListener('click', e => {
      const b = e.target.closest('[data-rmenu-type]');
      if (b) this._reviewApplyMenu(b.dataset.rmenuType);
    });
    this._reviewMenuDoc = e => {
      if (!e.target.closest('#rblock-menu') && !e.target.closest('#rblock-gutter')) this._reviewCloseMenu();
    };
    document.addEventListener('click', this._reviewMenuDoc);

    const saveRange = () => {
      const sel = window.getSelection();
      if (sel && sel.rangeCount && editor.contains(sel.anchorNode)) this._reviewRange = sel.getRangeAt(0).cloneRange();
    };
    const syncToolbar = () => {
      ['bold', 'italic', 'underline', 'strikeThrough', 'insertUnorderedList', 'insertOrderedList'].forEach(cmd => {
        const b = toolbar.querySelector('[data-rcmd="' + cmd + '"]');
        if (b) b.classList.toggle('on', document.queryCommandState(cmd));
      });
    };
    this._reviewSelHandler = () => { saveRange(); syncToolbar(); this._reviewUpdateFloat(); };
    document.addEventListener('selectionchange', this._reviewSelHandler);
    this._reviewFloatHandler = () => this._reviewUpdateFloat();
    window.addEventListener('scroll', this._reviewFloatHandler, true);
    window.addEventListener('resize', this._reviewFloatHandler);
    this._reviewGutterScroll = () => { const g = el.querySelector('#rblock-gutter'); if (g) g.classList.remove('show'); };
    window.addEventListener('scroll', this._reviewGutterScroll, true);

    editor.addEventListener('keyup', () => { saveRange(); this._reviewUpdateFloat(); });
    editor.addEventListener('mouseup', () => { saveRange(); this._reviewUpdateFloat(); });
    editor.addEventListener('focus', saveRange);
    editor.addEventListener('blur', () => { this._flushReviewSave(); });
    editor.addEventListener('paste', e => {
      e.preventDefault();
      const text = (e.clipboardData || window.clipboardData).getData('text/plain');
      document.execCommand('insertText', false, text);
    });
    editor.addEventListener('input', () => {
      const block = this._reviewBlockAtCaret(editor);
      if (block) {
        const t = block.textContent || '';
        if (t.startsWith('/') && t.length <= 12) this._reviewOpenSlash(block, t.slice(1));
        else {
          const ms = this._reviewMenuState;
          if (ms && ms.open && ms.mode === 'slash') this._reviewCloseMenu();
        }
      }
      this._reviewRenumber(editor);
      this._reviewUpdateEmpty(editor);
      this._reviewScheduleSave(editor);
      this._reviewUpdateFloat();
    });
    editor.addEventListener('keydown', e => {
      const ms = this._reviewMenuState;
      if (ms && ms.open) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (!ms.options || !ms.options.length) return;
          ms.active = (ms.active + (e.key === 'ArrowDown' ? 1 : -1) + ms.options.length) % ms.options.length;
          this._reviewRenderMenu();
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (ms.options && ms.options[ms.active]) this._reviewApplyMenu(ms.options[ms.active].type);
          return;
        }
        if (e.key === 'Escape') { e.preventDefault(); this._reviewCloseMenu(); return; }
      }
      const block = this._reviewBlockAtCaret(editor);
      if (!block) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const type = block.dataset.type || 'text';
        if (type !== 'text' && !block.textContent.trim()) {
          this._reviewSetBlockType(block, 'text');
          block.innerHTML = '<br>';
          this._reviewRenumber(editor);
          this._reviewUpdateEmpty(editor);
          this._reviewPlaceCaret(block, true);
          this._reviewScheduleSave(editor);
          return;
        }
        this._reviewSplitBlock(block, (type === 'bullet' || type === 'number') ? type : 'text');
        this._reviewRenumber(editor);
        this._reviewUpdateEmpty(editor);
        this._reviewScheduleSave(editor);
        return;
      }
      if (e.key === 'Backspace') {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        const range = sel.getRangeAt(0);
        if (!range.collapsed) return;
        const pre = range.cloneRange();
        pre.selectNodeContents(block);
        pre.setEnd(range.startContainer, range.startOffset);
        if (pre.toString().replace(/\u200b/g, '').length) return;
        const prev = block.previousElementSibling;
        if (!prev || !prev.classList || !prev.classList.contains('rblock')) return;
        e.preventDefault();
        if (!block.textContent.trim()) block.remove();
        else {
          const html = block.innerHTML;
          prev.innerHTML = (prev.innerHTML || '').replace(/<br\s*\/?>$/i, '') + html;
          block.remove();
        }
        if (![...editor.children].some(b => b.classList && b.classList.contains('rblock'))) editor.appendChild(this._reviewNewBlock('text'));
        this._reviewPlaceCaret(prev, true);
        this._reviewRenumber(editor);
        this._reviewUpdateEmpty(editor);
        this._reviewScheduleSave(editor);
      }
    });

    const gutter = el.querySelector('#rblock-gutter');
    if (gutter) {
      let hideTimer = null;
      const showFor = block => {
        const r = block.getBoundingClientRect();
        gutter.style.left = Math.max(8, r.left - 34) + 'px';
        gutter.style.top = (r.top + 2) + 'px';
        gutter.classList.add('show');
        this._reviewHoverBlock = block;
      };
      editor.addEventListener('mousemove', e => {
        const b = e.target.closest ? e.target.closest('.rblock') : null;
        if (b && editor.contains(b)) showFor(b);
      });
      editor.addEventListener('mouseleave', () => {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => { if (!gutter.matches(':hover')) gutter.classList.remove('show'); }, 200);
      });
      gutter.addEventListener('mouseenter', () => clearTimeout(hideTimer));
      gutter.addEventListener('mouseleave', () => {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => gutter.classList.remove('show'), 150);
      });
      const addBtn = gutter.querySelector('[data-rg-add]');
      if (addBtn) addBtn.onclick = () => {
        const cur = this._reviewHoverBlock;
        if (!cur || !editor.contains(cur)) return;
        const nb = this._reviewNewBlock('text');
        cur.after(nb);
        editor.focus();
        this._reviewPlaceCaret(nb, false);
        this._reviewRenumber(editor);
        this._reviewUpdateEmpty(editor);
        this._reviewScheduleSave(editor);
        gutter.classList.remove('show');
      };
      const menuBtn = gutter.querySelector('[data-rg-menu]');
      if (menuBtn) menuBtn.onclick = () => {
        const cur = this._reviewHoverBlock;
        if (cur && editor.contains(cur)) this._reviewOpenMenu(cur, 'block');
      };
    }

    toolbar.addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
    const restoreRange = () => {
      editor.focus();
      if (this._reviewRange) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(this._reviewRange);
      }
    };
    toolbar.querySelectorAll('.rt-btn[data-rcmd], .rt-btn[data-rblock], .rt-btn[data-rclear]').forEach(btn => {
      btn.onclick = () => {
        restoreRange();
        if (btn.dataset.rclear) {
          document.execCommand('removeFormat', false, null);
        } else if (btn.dataset.rblock) {
          const block = this._reviewBlockAtCaret(editor);
          if (block) {
            const type = btn.dataset.rblock === 'blockquote' ? 'quote' : btn.dataset.rblock;
            this._reviewSetBlockType(block, type);
            this._reviewRenumber(editor);
            this._reviewUpdateEmpty(editor);
          }
        } else if (btn.dataset.rcmd) {
          document.execCommand(btn.dataset.rcmd, false, btn.dataset.rcmd === 'hiliteColor' ? '#F6E7C6' : null);
        }
        this._reviewScheduleSave(editor);
        syncToolbar();
        this._reviewUpdateFloat();
      };
    });
    toolbar.querySelectorAll('[data-rtoggle]').forEach(btn => {
      btn.onclick = () => {
        const wrap = btn.closest('.rt-pop-wrap');
        const pop = wrap && wrap.querySelector('.rt-pop');
        if (!pop) return;
        const open = pop.classList.contains('open');
        toolbar.querySelectorAll('.rt-pop.open').forEach(p => p.classList.remove('open'));
        if (!open) pop.classList.add('open');
      };
    });
    toolbar.querySelectorAll('[data-rsize]').forEach(btn => {
      btn.onclick = () => {
        restoreRange();
        this._reviewApplyInlineStyle('fontSize', btn.dataset.rsize);
        const pop = btn.closest('.rt-pop'); if (pop) pop.classList.remove('open');
        this._reviewScheduleSave(editor);
        this._reviewUpdateFloat();
      };
    });
    toolbar.querySelectorAll('[data-rcolor]').forEach(btn => {
      btn.onclick = () => {
        restoreRange();
        this._reviewApplyInlineStyle('color', btn.dataset.rcolor);
        const pop = btn.closest('.rt-pop'); if (pop) pop.classList.remove('open');
        this._reviewScheduleSave(editor);
        this._reviewUpdateFloat();
      };
    });
    this._reviewPopHandler = e => {
      if (!e.target.closest('.rt-pop-wrap')) toolbar.querySelectorAll('.rt-pop.open').forEach(p => p.classList.remove('open'));
    };
    document.addEventListener('click', this._reviewPopHandler);

    const list = el.querySelector('#review-expense-list');
    if (list) {
      list.addEventListener('click', e => {
        const ins = e.target.closest('[data-re-insert]');
        if (ins) { this._reviewInsertExpense(ins.dataset.reInsert); return; }
        const mark = e.target.closest('[data-re-mark]');
        if (mark) this._reviewToggleMark(mark.dataset.reMark, mark.dataset.reId);
      });
    }
    const hlBox = el.querySelector('#review-highlights');
    if (hlBox) {
      hlBox.addEventListener('click', e => {
        const chip = e.target.closest('[data-re-chip]');
        if (chip) this._reviewInsertExpense(chip.dataset.reChip);
      });
    }
    const search = el.querySelector('#review-search');
    if (search) {
      search.addEventListener('input', () => {
        const q = search.value.trim().toLowerCase();
        if (!list) return;
        list.querySelectorAll('.re-item').forEach(item => {
          item.hidden = !!q && (item.dataset.search || '').indexOf(q) < 0;
        });
      });
    }
  },

  _reviewScheduleSave(editor) {
    this._reviewDirty = true;
    const stateEl = document.getElementById('review-save-state');
    if (stateEl) stateEl.textContent = '编辑中…';
    clearTimeout(this._reviewTimer);
    this._reviewTimer = setTimeout(() => this._saveReviewNow(), 800);
  },
  _flushReviewSave() {
    clearTimeout(this._reviewTimer);
    this._reviewTimer = null;
    if (this._reviewDirty) this._saveReviewNow();
  },
  _saveReviewNow() {
    const editor = document.getElementById('review-editor');
    if (!editor) { this._reviewDirty = false; return; }
    const st = this.state.stats;
    const content = this._sanitizeReviewHTML(editor.innerHTML);
    const highlights = this._reviewHighlightsState || { satisfied: [], unsatisfied: [] };
    const key = this._reviewKeyOf(st);
    const row = { period_type: st.period, period: key, content, highlights };
    const idx = (this.state.reviews || []).findIndex(r => r.period_type === st.period && r.period === key);
    if (idx >= 0) this.state.reviews[idx] = { ...this.state.reviews[idx], ...row };
    else this.state.reviews.push({ ...row, id: 'tmp-' + key });
    this._reviewDirty = false;
    const stateEl = document.getElementById('review-save-state');
    if (stateEl) stateEl.textContent = '保存中…';
    Store.saveReview(row).then(saved => {
      if (saved) {
        const i = (this.state.reviews || []).findIndex(r => r.period_type === row.period_type && r.period === row.period);
        if (i >= 0) this.state.reviews[i] = saved; else this.state.reviews.push(saved);
      }
      const s2 = document.getElementById('review-save-state');
      if (s2 && !this._reviewDirty) s2.textContent = '已保存';
    }).catch(e => {
      const s2 = document.getElementById('review-save-state');
      if (s2) s2.textContent = '保存失败';
      this.toast(e.message || '复盘保存失败', 'err');
    });
  },
  _reviewExpenseById(id) {
    return (this._reviewExpenses || []).find(r => r.id === id) || null;
  },
  _reviewInsertExpense(id) {
    const rec = this._reviewExpenseById(id);
    if (!rec) return;
    const editor = document.getElementById('review-editor');
    if (!editor) return;
    editor.focus();
    if (this._reviewRange && editor.contains(this._reviewRange.commonAncestorContainer)) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(this._reviewRange);
    } else {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    document.execCommand('insertHTML', false, this._reviewMentionHTML(this._reviewSnap(rec)));
    this._reviewScheduleSave(editor);
  },
  _reviewToggleMark(kind, id) {
    const rec = this._reviewExpenseById(id);
    if (!rec) return;
    const hi = this._reviewHighlightsState || { satisfied: [], unsatisfied: [] };
    const snap = this._reviewSnap(rec);
    const list = hi[kind];
    const idx = list.findIndex(x => x.id === id);
    if (idx >= 0) list.splice(idx, 1);
    else {
      if (kind === 'satisfied') hi.unsatisfied = hi.unsatisfied.filter(x => x.id !== id);
      else hi.satisfied = hi.satisfied.filter(x => x.id !== id);
      list.push(snap);
    }
    this._reviewHighlightsState = hi;
    const box = document.getElementById('review-highlights');
    if (box) box.innerHTML = this._reviewHighlightGroupsHTML(hi);
    const listEl = document.getElementById('review-expense-list');
    if (listEl) {
      listEl.querySelectorAll('[data-re-mark][data-re-id="' + id + '"]').forEach(b => {
        b.classList.toggle('on', hi[b.dataset.reMark].some(x => x.id === id));
      });
    }
    this._reviewScheduleSave(document.getElementById('review-editor'));
  },
  _reviewApplyInlineStyle(prop, value) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const span = document.createElement('span');
    if (prop === 'fontSize') span.style.fontSize = value;
    else if (prop === 'color') span.style.color = value;
    else return;
    try {
      if (range.collapsed) {
        span.appendChild(document.createTextNode('\u200b'));
        range.insertNode(span);
      } else {
        try { range.surroundContents(span); }
        catch (e) { span.appendChild(range.extractContents()); range.insertNode(span); }
      }
    } catch (e) { return; }
    sel.removeAllRanges();
    const r = document.createRange();
    r.selectNodeContents(span);
    sel.addRange(r);
    this._reviewRange = r.cloneRange();
  },

  /* ---------- 账户盘点 ---------- */
  _acctCurrentKey(mode) {
    const d = new Date();
    if (mode === 'year') return String(d.getFullYear());
    return d.getFullYear() + '-H' + (d.getMonth() < 6 ? '1' : '2');
  },
  _acctPrevKey(mode, key) {
    if (mode === 'year') return String(Number(key) - 1);
    const [y, h] = String(key).split('-H');
    return h === '1' ? (Number(y) - 1) + '-H2' : y + '-H1';
  },
  _acctNextKey(mode, key) {
    if (mode === 'year') return String(Number(key) + 1);
    const [y, h] = String(key).split('-H');
    return h === '1' ? y + '-H2' : (Number(y) + 1) + '-H1';
  },
  _acctLabel(mode, key) {
    if (mode === 'year') return key + '年';
    const [y, h] = String(key).split('-H');
    return y + (h === '1' ? ' 上' : ' 下');
  },
  _acctPeriods(mode, end) {
    const out = [end];
    let k = end;
    for (let i = 0; i < 3; i++) { k = this._acctPrevKey(mode, k); out.unshift(k); }
    return out;
  },
  _acctNet(mode, key) {
    const st = this.state.stats;
    const lid = st.scope === 'all' ? null : this.state.currentLedgerId;
    let rs = this.state.records.filter(r => !lid || r.ledger_id === lid);
    if (mode === 'year') {
      rs = rs.filter(r => yearOf(r.date) === key);
    } else {
      const [y, h] = String(key).split('-H');
      const from = h === '1' ? 1 : 7, to = h === '1' ? 6 : 12;
      rs = rs.filter(r => {
        const mm = Number((r.date || '').slice(5, 7));
        return yearOf(r.date) === y && mm >= from && mm <= to;
      });
    }
    let income = 0, expense = 0;
    rs.forEach(r => {
      const v = Number(r.amount) || 0;
      const k = r.kind || (lid ? this.kindOf(lid, r.category) : (this.catByName(r.ledger_id, r.category) || {}).kind || 'expense');
      if (k === 'income') income += v; else expense += v;
    });
    return { income, expense, net: income - expense };
  },
  _acctMetaOf(acc, period) {
    return (acc && acc.meta && acc.meta[period]) || {};
  },
  _acctSummaryText(accounts, total, open, diff, checked, latest) {
    if (!accounts.length) return '还没有账户。先添加账户，再录入本期余额、盘点日期和备注。';
    const delta = total - open;
    const pct = open ? delta / open * 100 : null;
    const deltaTxt = open
      ? `，较上期${delta >= 0 ? '增加' : '减少'} ${fmtMoney(Math.abs(delta))}${pct !== null ? '（' + (delta >= 0 ? '+' : '') + pct.toFixed(1) + '%）' : ''}`
      : '';
    const diffTxt = Math.abs(diff) < 1
      ? '与记账推算基本一致。'
      : `与记账推算差额 ${diff >= 0 ? '+' : '-'}${fmtMoney(Math.abs(diff), { plain: true })}，建议核对漏记、未入账或账户间转账。`;
    return `本期共 ${accounts.length} 个账户，总资产 ${fmtMoney(total)}${deltaTxt}；已盘点 ${checked}/${accounts.length} 个${latest ? '，最近盘点 ' + latest : ''}。${diffTxt}`;
  },
  _acctViewHTML() {
    const ac = this.state.acct;
    if (!ac.end) ac.end = this._acctCurrentKey(ac.mode);
    // 切换模式后旧 end 可能不是合法格式，重置为当前期
    if (ac.mode === 'year' && String(ac.end).indexOf('-H') >= 0) ac.end = this._acctCurrentKey('year');
    if (ac.mode !== 'year' && String(ac.end).indexOf('-H') < 0) ac.end = this._acctCurrentKey('half');
    const period = ac.end;
    const prevKey = this._acctPrevKey(ac.mode, period);
    const accounts = (this.state.accounts || []).slice().sort((a, b) => (Number(a.sort) || 0) - (Number(b.sort) || 0));
    const curKey = this._acctCurrentKey(ac.mode);
    const canNext = period !== curKey;
    const fmtCell = v => { const n = Number(v); return n ? n.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : ''; };
    const totalOf = key => accounts.reduce((s, a) => s + (Number((a.balances || {})[key]) || 0), 0);
    const open = totalOf(prevKey), actual = totalOf(period);
    const netInfo = this._acctNet(ac.mode, period);
    const theory = open + netInfo.net;
    const diff = actual - theory;
    const delta = actual - open;
    const deltaPct = open ? delta / open * 100 : null;
    const checkedCount = accounts.filter(a => this._acctMetaOf(a, period).checked_at).length;
    const latest = accounts.map(a => this._acctMetaOf(a, period).checked_at).filter(Boolean).sort().pop() || '';
    const missingMeta = Store.missingCol('account_snapshots', 'meta');

    return `<div class="card stats-acct-card">
      <div class="card-head">
        <div><div class="card-title">账户盘点</div><div class="card-sub">记录每个账户的期末余额、盘点日期与备注 · 自动汇总并与记账对账</div></div>
        <button type="button" class="btn btn-primary" id="acct-add">＋ 添加账户</button>
      </div>
      ${Store.accountsMissing ? '<div class="acct-missing">云端尚未创建 account_snapshots 表，当前数据仅保存在本浏览器。请到「设置 → 云端同步」重新执行建表 SQL，完成后会自动迁移。</div>' : ''}
      ${missingMeta ? '<div class="acct-missing">云端 account_snapshots 表还缺 meta 列，备注和盘点日期暂时只保存在本机。请在 Supabase 执行：<code>alter table public.account_snapshots add column if not exists meta jsonb not null default \'{}\'::jsonb;</code></div>' : ''}
      <div class="acct-toolbar">
        <div class="seg">
          <button type="button" data-acct-mode="half" class="${ac.mode === 'half' ? 'on' : ''}">半年</button>
          <button type="button" data-acct-mode="year" class="${ac.mode === 'year' ? 'on' : ''}">年度</button>
        </div>
        <div class="acct-pager">
          <button type="button" data-acct-nav="-1" title="往前">‹</button>
          <span>盘点期间 <b>${this._acctLabel(ac.mode, period)}</b></span>
          <button type="button" data-acct-nav="1" title="往后" ${canNext ? '' : 'disabled'}>›</button>
        </div>
      </div>

      <div class="acct-overview">
        <div class="acct-kpis">
          <div><span>本期总资产</span><b class="ao-total">${fmtMoney(actual)}</b></div>
          <div><span>较上期</span><b class="ao-delta ${delta >= 0 ? 'up' : 'down'}">${open ? (delta >= 0 ? '+' : '-') + fmtMoney(Math.abs(delta), { plain: true }) + (deltaPct !== null ? '（' + (delta >= 0 ? '+' : '') + deltaPct.toFixed(1) + '%）' : '') : '—'}</b></div>
          <div><span>已盘点</span><b class="ao-checked">${checkedCount}/${accounts.length}</b></div>
          <div><span>最近盘点</span><b class="ao-latest">${latest || '—'}</b></div>
        </div>
        <div class="acct-summary-text" id="acct-summary-text">${this._acctSummaryText(accounts, actual, open, diff, checkedCount, latest)}</div>
      </div>

      ${accounts.length ? `<div class="acct-scroll">
        <table class="acct-table acct-inv">
          <thead><tr>
            <th class="acct-th-name">账户</th>
            <th class="num">本期余额</th>
            <th class="num">较上期</th>
            <th>盘点日期</th>
            <th class="acct-th-note">备注</th>
            <th></th>
          </tr></thead>
          <tbody>
            ${accounts.map((a, i) => {
              const meta = this._acctMetaOf(a, period);
              const curV = Number((a.balances || {})[period]) || 0;
              const prevV = Number((a.balances || {})[prevKey]) || 0;
              const rowDelta = curV - prevV;
              return `<tr class="acct-row" data-aid="${a.id}">
                <td class="acct-name-cell">
                  <button type="button" class="acct-name-btn" data-rename-acct="${a.id}" title="点击重命名">
                    <i class="acct-dot" style="background:${PALETTE[i % PALETTE.length]}"></i>
                    <span><b>${esc(a.name)}</b><em>${esc(a.type || '储蓄卡')}</em></span>
                  </button>
                </td>
                <td class="num"><input class="acct-in" data-aid="${a.id}" data-pk="${period}" inputmode="decimal" value="${fmtCell(curV)}" placeholder="—" aria-label="${esc(a.name)} ${this._acctLabel(ac.mode, period)}余额"></td>
                <td class="num acct-row-delta ${rowDelta > 0 ? 'up' : rowDelta < 0 ? 'down' : ''}" data-row-delta="${a.id}">${prevV ? (rowDelta >= 0 ? '+' : '-') + fmtMoney(Math.abs(rowDelta), { plain: true }) : '—'}</td>
                <td><input type="text" class="cal-input acct-date" data-aid="${a.id}" value="${esc(meta.checked_at || '')}" data-date="${esc(meta.checked_at || '')}" data-cal-mode="day" readonly placeholder="选择日期" aria-label="${esc(a.name)} 盘点日期"></td>
                <td class="acct-note-cell"><input type="text" class="acct-note" data-aid="${a.id}" value="${esc(meta.note || '')}" placeholder="补充说明，如利率、备注…" maxlength="120" aria-label="${esc(a.name)} 备注"></td>
                <td><button type="button" class="acct-del" data-del-acct="${a.id}" title="删除账户">✕</button></td>
              </tr>`;
            }).join('')}
          </tbody>
          <tfoot>
            <tr class="acct-total-row">
              <td>合计资产</td>
              <td class="num acct-total">${fmtMoney(actual, { plain: true })}</td>
              <td colspan="4" class="acct-total-note">${accounts.length} 个账户 · 已盘点 ${checkedCount} 个</td>
            </tr>
          </tfoot>
        </table>
      </div>` : '<div class="empty acct-empty"><p>还没有账户，点右上角「添加账户」开始盘点</p></div>'}

      <div class="acct-recon" data-net="${netInfo.net}">
        <div class="acct-recon-line">
          <span>期初 ${this._acctLabel(ac.mode, prevKey)}</span><b class="ar-open">${fmtMoney(open)}</b>
          <span>+</span><span>记账净收支</span><b>${fmtMoney(netInfo.net)}</b>
          <span>=</span><span>理论期末</span><b class="ar-theory">${fmtMoney(theory)}</b>
        </div>
        <div class="acct-recon-right">
          <span>实际期末</span><b class="ar-actual">${fmtMoney(actual)}</b>
          <span class="acct-diff ${Math.abs(diff) < 1 ? 'ok' : ''}">差额 ${diff >= 0 ? '+' : '-'}${fmtMoney(Math.abs(diff), { plain: true })}</span>
        </div>
      </div>
      <div class="acct-foot">期初 + 记账净收支 = 理论期末；差额可帮助发现漏记、未入账或账户间转账。账户级对账需在记账时记录账户，目前为总额对账。</div>
    </div>`;
  },
  _bindAcct(el) {
    const ac = this.state.acct;
    el.querySelectorAll('[data-acct-mode]').forEach(b => {
      b.onclick = () => { ac.mode = b.dataset.acctMode; ac.end = this._acctCurrentKey(ac.mode); this.renderStats(); };
    });
    el.querySelectorAll('[data-acct-nav]').forEach(b => {
      b.onclick = () => {
        const dir = Number(b.dataset.acctNav);
        if (dir > 0 && ac.end === this._acctCurrentKey(ac.mode)) return;
        ac.end = dir < 0 ? this._acctPrevKey(ac.mode, ac.end) : this._acctNextKey(ac.mode, ac.end);
        this.renderStats();
      };
    });
    const add = el.querySelector('#acct-add');
    if (add) add.onclick = () => this.addAccountSnapshot();
    el.querySelectorAll('[data-rename-acct]').forEach(b => { b.onclick = () => this.renameAccount(b.dataset.renameAcct); });
    el.querySelectorAll('[data-del-acct]').forEach(b => { b.onclick = () => this.removeAccountSnapshot(b.dataset.delAcct); });
    el.querySelectorAll('.acct-in').forEach(inp => {
      inp.addEventListener('focus', () => { inp.value = String(inp.value).replace(/,/g, ''); });
      inp.addEventListener('input', () => this._acctRecalc(el));
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
      inp.addEventListener('blur', () => this._saveAcctCell(el, inp));
    });
    el.querySelectorAll('.acct-date').forEach(inp => {
      inp.addEventListener('click', () => this.openCalendar(inp, 'day'));
      inp.addEventListener('change', () => this._saveAcctMeta(el, inp.dataset.aid, { checked_at: inp.value }));
    });
    el.querySelectorAll('.acct-note').forEach(inp => {
      inp.addEventListener('change', () => this._saveAcctMeta(el, inp.dataset.aid, { note: inp.value }));
    });
    this._acctRecalc(el);
  },
  _acctRecalc(el) {
    const ac = this.state.acct;
    const period = ac.end;
    const prevKey = this._acctPrevKey(ac.mode, period);
    const accounts = this.state.accounts || [];
    const num = v => Number(String(v).replace(/[^0-9.-]/g, '')) || 0;
    let total = 0;
    el.querySelectorAll('.acct-in').forEach(inp => { total += num(inp.value); });
    const totalCell = el.querySelector('.acct-total');
    if (totalCell) totalCell.textContent = fmtMoney(total, { plain: true });

    // 每个账户较上期
    el.querySelectorAll('[data-row-delta]').forEach(cell => {
      const aid = cell.dataset.rowDelta;
      const acc = accounts.find(a => a.id === aid);
      const inp = el.querySelector('.acct-in[data-aid="' + aid + '"]');
      const cur = inp ? num(inp.value) : (Number((acc && acc.balances || {})[period]) || 0);
      const prev = Number((acc && acc.balances || {})[prevKey]) || 0;
      if (!prev) { cell.textContent = '—'; cell.className = 'num acct-row-delta'; return; }
      const d = cur - prev;
      cell.textContent = (d >= 0 ? '+' : '-') + fmtMoney(Math.abs(d), { plain: true });
      cell.className = 'num acct-row-delta ' + (d >= 0 ? 'up' : 'down');
    });

    // 总览
    const open = accounts.reduce((s, a) => s + (Number((a.balances || {})[prevKey]) || 0), 0);
    const delta = total - open;
    const deltaPct = open ? delta / open * 100 : null;
    const checked = accounts.filter(a => this._acctMetaOf(a, period).checked_at).length;
    const latest = accounts.map(a => this._acctMetaOf(a, period).checked_at).filter(Boolean).sort().pop() || '—';
    const setText = (sel, txt, cls) => { const n = el.querySelector(sel); if (!n) return; n.textContent = txt; if (cls !== undefined) n.className = cls; };
    setText('.ao-total', fmtMoney(total));
    setText('.ao-delta', open ? (delta >= 0 ? '+' : '-') + fmtMoney(Math.abs(delta), { plain: true }) + (deltaPct !== null ? '（' + (delta >= 0 ? '+' : '') + deltaPct.toFixed(1) + '%）' : '') : '—', 'ao-delta ' + (delta >= 0 ? 'up' : 'down'));
    setText('.ao-checked', checked + '/' + accounts.length);
    setText('.ao-latest', latest);
    const totalNote = el.querySelector('.acct-total-note');
    if (totalNote) totalNote.textContent = accounts.length + ' 个账户 · 已盘点 ' + checked + ' 个';

    // 对账
    const recon = el.querySelector('.acct-recon');
    if (!recon) return;
    const net = Number(recon.dataset.net) || 0;
    const theory = open + net, diff = total - theory;
    setText('.ar-open', fmtMoney(open));
    setText('.ar-theory', fmtMoney(theory));
    setText('.ar-actual', fmtMoney(total));
    const badge = recon.querySelector('.acct-diff');
    if (badge) {
      badge.textContent = '差额 ' + (diff >= 0 ? '+' : '-') + fmtMoney(Math.abs(diff), { plain: true });
      badge.className = 'acct-diff' + (Math.abs(diff) < 1 ? ' ok' : '');
    }
    const st = el.querySelector('#acct-summary-text');
    if (st) st.textContent = this._acctSummaryText(accounts, total, open, diff, checked, latest === '—' ? '' : latest);
  },
  async _saveAcctCell(el, inp) {
    const aid = inp.dataset.aid;
    const period = this.state.acct.end;
    const v = Number(String(inp.value).replace(/[^0-9.-]/g, '')) || 0;
    inp.value = v ? v.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '';
    const acc = (this.state.accounts || []).find(a => a.id === aid);
    if (!acc) return;
    acc.balances = acc.balances || {};
    acc.balances[period] = v;
    // 首次填余额自动带上今天的盘点日期，之后可手动改
    if (v) {
      acc.meta = acc.meta || {};
      const meta = acc.meta[period] || {};
      if (!meta.checked_at) {
        meta.checked_at = todayStr();
        acc.meta[period] = meta;
        const dateInp = el.querySelector('.acct-date[data-aid="' + aid + '"]');
        if (dateInp && !dateInp.value) { dateInp.value = meta.checked_at; dateInp.dataset.date = meta.checked_at; }
      }
    }
    try {
      const saved = await Store.saveAccount(acc);
      if (saved && saved.id && !acc.id) acc.id = saved.id;
    } catch (e) {
      this.toast(e.message || '余额保存失败', 'err');
    }
    this._acctRecalc(el);
  },
  async _saveAcctMeta(el, aid, patch) {
    const acc = (this.state.accounts || []).find(a => a.id === aid);
    if (!acc) return;
    const period = this.state.acct.end;
    acc.meta = acc.meta || {};
    acc.meta[period] = { ...(acc.meta[period] || {}), ...patch };
    try {
      await Store.saveAccount(acc);
    } catch (e) {
      this.toast(e.message || '备注保存失败', 'err');
    }
    this._acctRecalc(el);
  },
  async addAccountSnapshot() {
    const types = ['储蓄卡', '信用卡', '支付宝', '微信', '现金', '投资', '其他'];
    const m = this.openModal(`
      <div class="modal-title">添加账户<button class="icon-btn" style="display:flex" data-close>✕</button></div>
      <div class="field"><label>账户名称</label><input id="acct-name" type="text" placeholder="如：招商银行 · 工资卡" autocomplete="off"></div>
      <div class="field"><label>账户类型</label><select id="acct-type">${types.map(t => '<option value="' + t + '">' + t + '</option>').join('')}</select></div>
      <div class="modal-acts">
        <button class="btn btn-ghost" type="button" data-close>取消</button>
        <button class="btn btn-primary" type="button" data-yes>添加</button>
      </div>`);
    this.enhanceSelects(m);
    const submit = async () => {
      const name = (m.querySelector('#acct-name').value || '').trim();
      if (!name) { this.toast('请输入账户名称', 'err'); return; }
      const type = m.querySelector('#acct-type').value || '储蓄卡';
      this.closeModal();
      const acc = { name, type, balances: {}, sort: (this.state.accounts || []).length };
      try {
        const row = await Store.saveAccount(acc);
        this.state.accounts.push(row);
        this.renderStats();
        this.toast('账户已添加', 'ok');
      } catch (e) {
        this.toast(e.message || '添加账户失败', 'err');
      }
    };
    m.querySelector('[data-yes]').onclick = submit;
    m.querySelector('#acct-name').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    setTimeout(() => { const i = m.querySelector('#acct-name'); if (i) i.focus(); }, 0);
  },
  async renameAccount(id) {
    const acc = (this.state.accounts || []).find(a => a.id === id);
    if (!acc) return;
    const name = await this.promptDialog('重命名账户', '账户名称', acc.name);
    if (!name || name === acc.name) return;
    acc.name = name;
    try {
      await Store.saveAccount(acc);
      this.renderStats();
    } catch (e) {
      this.toast(e.message || '重命名失败', 'err');
    }
  },
  async removeAccountSnapshot(id) {
    const acc = (this.state.accounts || []).find(a => a.id === id);
    if (!acc) return;
    const ok = await this.confirmDialog('删除账户', '将删除「' + acc.name + '」在所有期间的余额记录，确定吗？');
    if (!ok) return;
    try {
      await Store.removeAccount(id);
      this.state.accounts = this.state.accounts.filter(a => a.id !== id);
      this.renderStats();
      this.toast('账户已删除', 'ok');
    } catch (e) {
      this.toast(e.message || '删除失败', 'err');
    }
  },

  /* ---------- 好物标签多选面板（记账/编辑弹窗共用） ---------- */
  /* 标签图标 HTML（无图标返回空字符串） */
  tagEmoHTML(tag) {
    const em = goodsTagEmoji(tag);
    return em ? '<span class="tag-emo">' + em + '</span>' : '';
  },
  goodsTagPickerHTML() {
    return GOODS_TAG_GROUPS.map(g => {
      const opts = g.subs.length
        ? g.subs.map(s => ({ tag: g.name + '-' + s, label: s }))
        : [{ tag: g.name, label: g.name }];
      return `
      <div class="tag-picker-group">
        <span class="tag-picker-name">${esc(g.name)}</span>
        <div class="tag-picker-opts">
          ${opts.map(o => '<label class="tag-opt"><input type="checkbox" value="' + esc(o.tag) + '"><span>' + this.tagEmoHTML(o.tag) + esc(o.label) + '</span></label>').join('')}
        </div>
      </div>`;
    }).join('');
  },
  /* 勾选/取消「收入好物仓库」时显示/隐藏标签面板，取消时清空已选 */
  bindFavTags(favEl, fieldEl, pickerSel) {
    if (!favEl || !fieldEl) return;
    const sync = () => {
      fieldEl.style.display = favEl.checked ? '' : 'none';
      if (!favEl.checked) document.querySelectorAll(pickerSel + ' input[type=checkbox]').forEach(i => { i.checked = false; });
    };
    favEl.onchange = sync;
    sync();
  },
  /* 读取面板内勾选的标签（规范化） */
  pickedTags(pickerSel) {
    return normGoodsTags(Array.from(document.querySelectorAll(pickerSel + ' input[type=checkbox]:checked')).map(i => i.value));
  },

  /* ---------- 评分编解码 ----------
   * records.rating 是 integer 列。为不改线上表结构就支持「负向 + 半星」，新值编码：
   *   0         未评分
   *   1..5      旧数据（整数星）
   *   102..110  正向 1~5 星，每 0.5 星 +1（3.5 星 = 107）
   *   202..210  负向 1~5 星（-3.5 星 = 207）
   * 旧值（1..5）不会被误读成新编码，无需数据迁移。 */
  encodeRating(value, negative) {
    const mag = Math.abs(Number(value) || 0);
    if (!mag) return 0;
    const half = Math.max(1, Math.min(10, Math.round(mag * 2)));
    return (negative ? 200 : 100) + half;
  },
  ratingInfo(rec) {
    const v = Number(rec && rec.rating) || 0;
    if (v >= 200) return { value: -((v - 200) / 2), mag: (v - 200) / 2, neg: true };
    if (v >= 100) return { value: (v - 100) / 2, mag: (v - 100) / 2, neg: false };
    return { value: v, mag: Math.abs(v), neg: v < 0 };
  },
  ratingStars(rec) {
    const info = this.ratingInfo(rec);
    if (!info.mag) return '';
    const full = Math.floor(info.mag);
    const half = info.mag - full >= 0.5;
    return '<span class="rec-stars' + (info.neg ? ' neg' : '') + '">' + (info.neg ? '−' : '') + '★'.repeat(full) + (half ? '½' : '') + '</span>';
  },

  /* ---------- 新增 / 编辑记账：工作台（单笔 / 清单） ----------
     edit 传入 { record } 编辑单笔，或 { records: [...], listId } 编辑整张清单。
     编辑态沿用同一个弹窗，保存改为更新已有记录（清单里删掉的行会被同步删除）。 */
  addRecordModal(ledgerId, date, preCat, preSub, rental, continuous, edit) {
    const cats = this.catsOf(ledgerId);
    if (!cats.length) return this.toast('当前账本还没有分类，请先到设置里添加分类', 'err');
    const editRec = edit && edit.record ? edit.record : null;
    const editList = edit && edit.records && edit.records.length ? edit.records : null;
    if (editRec) { preCat = editRec.category; preSub = editRec.sub; date = editRec.date || date; }
    if (editList) { preCat = editList[0].category; preSub = editList[0].sub; date = editList[0].date || date; }
    const today = todayStr();
    const wd = d => {
      const dt = new Date(String(d) + 'T00:00:00');
      return isNaN(dt.getTime()) ? '' : '周' + '日一二三四五六'[dt.getDay()];
    };
    const quote = s => esc(String(s == null ? '' : s));
    const catOf = name => this.catByName(ledgerId, name);
    const subsOf = name => { const c = catOf(name); return (c && Array.isArray(c.subs)) ? c.subs.slice() : []; };
    const kindOf = name => this.kindOf(ledgerId, name) || 'expense';
    let kind = preCat ? kindOf(preCat) : kindOf(cats[0].name);
    let cat = (preCat && catOf(preCat)) ? preCat : (cats.find(c => kindOf(c.name) === kind) || cats[0]).name;
    let sub = (preSub && subsOf(cat).includes(preSub)) ? preSub : (subsOf(cat)[0] || '');
    if (rental && !preCat && catOf(RENTAL_CAT)) { cat = RENTAL_CAT; sub = subsOf(cat)[0] || ''; }

    // 已关联旅行的记录：回填勾选状态与住宿，编辑时可直接改 / 取消
    const travelLink = editRec && window.Travel && window.Travel.linkOfRecord
      ? window.Travel.linkOfRecord(editRec.id) : null;
    const single0 = editRec ? (() => {
      const ri = this.ratingInfo(editRec);
      return {
        amount: Number(editRec.amount) ? String(Number(editRec.amount)) : '',
        note: editRec.note || '', remark: editRec.remark || '',
        fav: !!editRec.favorite, rental: !!editRec.rental,
        tripId: travelLink ? travelLink.tripId : '',
        hotelId: travelLink ? travelLink.hotelId : '',
        hotelName: '',
        status: editRec.status || '使用中', rating: ri.mag, neg: ri.neg,
        tags: recTags(editRec).slice(), platform: editRec.purchase_platform || '',
        spec: editRec.attribute || '', imgs: this.recImages(editRec)
      };
    })() : { amount: '', note: '', remark: '', fav: false, rental: !!rental, tripId: '', hotelId: '', hotelName: '', status: '使用中', rating: 0, neg: false, tags: [], platform: '', spec: '', imgs: [] };

    const st = {
      mode: editList ? 'list' : 'single', kind: kindOf(cat), cat, sub,
      date: date || today,
      single: single0,
      listTitle: editList ? (editList[0].list_title || '') : '', drawer: null, rows: []
    };
    let seq = 0;
    const newRow = (seed) => ({
      id: ++seq, title: '', cat: (seed && seed.cat) || st.cat, sub: (seed && seed.sub) || st.sub,
      rental: false, price: '', qty: '1', note: '', wish: false, status: '使用中',
      tags: [], platform: '', spec: '', remark: '', imgs: []
    });
    // 云端记录 → 清单行：note 里存的是「标题（×N）」，金额 = 单价 × 数量，这里还原成单价/数量
    const rowFromRecord = (r) => {
      const note = String(r.note || '');
      const mm = note.match(/（×(\d+)）\s*$/);
      const qty = mm ? Math.max(1, parseInt(mm[1], 10)) : 1;
      const title = mm ? note.slice(0, mm.index) : note;
      const amount = Number(r.amount) || 0;
      return {
        id: ++seq, recId: r.id, _orig: r,
        title, cat: r.category || st.cat, sub: r.sub || '',
        rental: !!r.rental,
        price: qty > 1 ? Math.round((amount / qty) * 100) / 100 : amount,
        qty: String(qty), note: '', wish: !!r.favorite, status: r.status || '使用中',
        tags: recTags(r).slice(), platform: r.purchase_platform || '',
        spec: r.attribute || '', remark: r.remark || '', imgs: this.recImages(r)
      };
    };
    if (editList) {
      editList.slice().sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
        .forEach(r => st.rows.push(rowFromRecord(r)));
    } else {
      st.rows.push(newRow());
    }

    const mask = this.openModal(`
      <div class="lgwb" id="lgwb">
        <header class="mh">
          <div class="mh-left">
            <span class="eyebrow" id="lgDateEyebrow">${esc(st.date)} · ${wd(st.date)}</span>
            <div class="mh-title"><h1 id="lgTitle">${editList ? '编辑清单' : editRec ? '编辑账单' : '记一笔'}</h1></div>
          </div>
          <div class="mode-switch" id="lgModeSwitch"${editRec && !editList ? ' hidden' : ''}>
            <button type="button" data-mode="single" class="on">单笔</button>
            <button type="button" data-mode="list">清单</button>
          </div>
          <div class="mh-right"><button type="button" class="icon-btn" data-close title="关闭">✕</button></div>
        </header>
        <div class="mb">
          <aside class="rail">
            <div class="rail-block rail-kind">
              <div class="rail-label">收支</div>
              <div class="type-switch" id="lgTypeSwitch">
                <button type="button" data-kind="expense"${st.kind === 'expense' ? ' class="on"' : ''}>支出</button>
                <button type="button" data-kind="income"${st.kind === 'income' ? ' class="on"' : ''}>收入</button>
              </div>
            </div>
            <div class="rail-block rail-cats">
              <div class="rail-label"><span>大类</span><em id="lgCatCount"></em></div>
              <div class="cat-grid" id="lgCatGrid"></div>
            </div>
            <div class="rail-block rail-subs">
              <div class="rail-label"><span>小类</span></div>
              <div class="sub-chips" id="lgSubChips"></div>
              <div class="rail-hint">清单模式下，每一行可单独选择分类</div>
            </div>
            <div class="rail-block rail-date">
              <div class="rail-label">日期</div>
              <input class="date-btn cal-input" id="lgDate" type="text" readonly value="${esc(st.date)}" data-date="${esc(st.date)}">
            </div>
            <div class="rail-more">
              <label class="mini-check"><input type="checkbox" id="lgRental"${st.single.rental ? ' checked' : ''}><span class="mc-full">归入出租屋账本</span><span class="mc-short">出租屋</span></label>
              <div class="trip-links" id="lgTripLinks"></div>
              <div class="hotel-link" id="lgHotelLink" hidden>
                <label>关联住宿</label>
                <div class="sub-chips" id="lgHotelChips"></div>
                <input id="lgHotelName" type="text" maxlength="30" placeholder="住宿名称，不填就用描述" hidden>
              </div>
            </div>
            <div class="rail-mobile">
              <select class="rm-select" id="lgCatSel" aria-label="大类"></select>
              <select class="rm-select" id="lgSubSel" aria-label="小类"></select>
            </div>
          </aside>
          <div class="main">
            <section class="pane" id="lgPaneSingle">
              <div class="single-amount-card">
                <div class="amount-label">金额</div>
                <div class="amount-row">
                  <span class="cny">¥</span>
                  <input id="lgAmt" type="text" inputmode="decimal" autocomplete="off" placeholder="0.00">
                  <span class="kind-tag" id="lgKindTag">支出</span>
                </div>
              </div>
              <div class="single-grid">
                <label class="input-card"><span>描述</span><input id="lgNote" type="text" maxlength="60" autocomplete="off" placeholder="选填，例如：周末采购"></label>
                <div class="input-card">
                  <div class="ic-head"><span>备注</span><button type="button" class="note-expand" id="lgNoteExpand" hidden>展开编辑</button></div>
                  <textarea id="lgRemark" rows="1" placeholder="选填，可写长备注"></textarea>
                </div>
              </div>
              <div class="single-detail">
                <div class="gi-row"><span class="gi-label">平台</span><input class="gi-input" id="lgGiPlat" type="text" maxlength="20" placeholder="如 宜家 / 淘宝" autocomplete="off"></div>
                <div class="gi-row"><span class="gi-label">规格</span><input class="gi-input" id="lgGiSpec" type="text" maxlength="40" placeholder="如 180×60cm / 黑色 M"></div>
              </div>
              <div class="wish-toggle-card">
                <div><b>存入好物仓库</b><p>填标签、状态与图片，自动统计使用成本</p></div>
                <button type="button" class="switch-btn" id="lgFav" role="switch" aria-checked="false" aria-label="存入好物仓库"><i></i></button>
              </div>
              <div class="good-inline" id="lgGood" hidden>
                <div class="gi-row"><span class="gi-label">标签</span><div class="gi-tags" id="lgGiTags"></div><button type="button" class="mini-add" id="lgGiTagAdd">＋ 标签</button></div>
                <div class="gi-row"><span class="gi-label">状态</span><div class="gi-chips" id="lgGiStatus"></div></div>
                <div class="single-media">
                  <div class="media-head"><span>图片</span><span>可多张 · 支持上传或链接</span></div>
                  <div class="thumb-grid" id="lgGiImgs"></div>
                </div>
              </div>
              <div class="inline-more">
                <span class="rate-label">评分</span>
                <button type="button" class="rate-sign" id="lgRateSign" title="切换正 / 负向">正向</button>
                <span class="rate-stars" id="lgRateStars"></span>
                <span class="rate-value" id="lgRateVal">未评分</span>
                <button type="button" class="rate-clear" id="lgRateClear">清除</button>
              </div>
            </section>
            <section class="pane" id="lgPaneList" hidden>
              <div class="list-head">
                <div class="list-title-wrap">
                  <span class="eyebrow">清单</span>
                  <input class="list-title" id="lgListTitle" type="text" maxlength="24" autocomplete="off" placeholder="未命名清单">
                  <span class="lg-count" id="lgListCount"></span>
                </div>
                <div class="list-head-actions">
                  <span class="calc-hint">单价 × 数量 = 金额</span>
                  <input class="date-btn list-date cal-input" id="lgListDate" type="text" readonly value="${esc(st.date)}" data-date="${esc(st.date)}">
                </div>
              </div>
              <div class="table-scroll">
                <table class="items">
                  <colgroup><col style="width:38px"><col style="width:23%"><col style="width:132px"><col style="width:96px"><col style="width:56px"><col style="width:92px"><col style="width:18%"><col style="width:74px"><col style="width:28px"></colgroup>
                  <thead><tr><th>#</th><th>标题</th><th>分类</th><th>单价</th><th>数量</th><th>金额</th><th>规格</th><th>好物</th><th></th></tr></thead>
                  <tbody id="lgRows"></tbody>
                  <tfoot><tr class="row-add"><td colspan="9"><button type="button" id="lgAddRow">＋ 添加一行</button></td></tr></tfoot>
                </table>
              </div>
              <div class="list-tip"><span class="tip-dot"></span>每一行都会生成一笔账单并归入同一张清单，可在记账本里整单编辑；勾选「好物」的行会同时进入好物仓库</div>
            </section>
          </div>
          <aside class="inspector" id="lgInspector">
            <div class="insp-inner">
              <div class="insp-head">
                <div><span class="eyebrow">好物</span><b id="lgInspName">—</b></div>
                <button type="button" class="icon-btn" id="lgInspClose" title="关闭">✕</button>
              </div>
              <div class="wish-strip" id="lgWishStrip"></div>
              <div class="insp-scroll" id="lgInspBody"></div>
              <div class="insp-end-hint">改动即时保存在这笔记录上，点保存后同步到云端</div>
            </div>
          </aside>
        </div>
        <footer class="mf">
          <div class="mf-total"><span class="mf-label">合计</span><span class="mf-num" id="lgTotal">¥0.00</span><span class="mf-sub" id="lgTotalSub"></span></div>
          <div class="mf-actions">
            <button type="button" class="btn-ghost danger" id="lgDelete"${(editRec || editList) ? '' : ' hidden'}>删除</button>
            <button type="button" class="btn-ghost" data-close>取消</button>
            <button type="button" class="btn-primary" id="lgSave">保存</button>
          </div>
        </footer>
      </div>`, false, 'lgwb-modal', 'lgwb-mask');

    const root = mask.querySelector('.lgwb');
    const modal = mask.querySelector('.modal');
    const $ = id => mask.querySelector('#' + id);
    const listTitleEl = $('lgListTitle');
    if (listTitleEl) listTitleEl.addEventListener('input', e => { st.listTitle = e.target.value; });
    const pops = [];
    const closePops = () => {
      while (pops.length) {
        const p = pops.pop();
        p.off();
        p.el.remove();
      }
    };
    const cleanup = () => { closePops(); };
    mask.addEventListener('click', e => { if (e.target === mask) cleanup(); });
    root.addEventListener('click', e => { if (e.target.closest('[data-close]')) cleanup(); });

    /* ---------- 旅行账册关联（勾选后这笔账同时进旅行账本） ---------- */
    const isStayCat = (c, s) => /酒店|民宿|住宿|客栈|旅馆|青旅/.test(String(c || '') + String(s || ''));
    let tripOptions = [];
    function paintTripLinks() {
      const box = $('lgTripLinks');
      if (!box) return;
      tripOptions = (window.Travel && window.Travel.activeTrips) ? window.Travel.activeTrips() : [];
      // 编辑已完成旅行的账单时，也要把该旅行显示出来，避免保存时被当成取消关联
      if (st.single.tripId && !tripOptions.some(t => t.id === st.single.tripId) && window.Travel.tripBrief) {
        const brief = window.Travel.tripBrief(st.single.tripId);
        if (brief) tripOptions = tripOptions.concat([brief]);
      }
      const show = st.kind === 'expense' && tripOptions.length > 0;
      box.hidden = !show;
      if (!show) { st.single.tripId = ''; st.single.hotelId = ''; box.innerHTML = ''; paintHotelLink(); return; }
      if (!tripOptions.some(t => t.id === st.single.tripId)) st.single.tripId = '';
      box.innerHTML = tripOptions.map(t =>
        '<label class="mini-check trip-check"><input type="checkbox" data-trip="' + esc(t.id) + '"' + (t.id === st.single.tripId ? ' checked' : '') + '>' +
        '<span class="mc-full">' + esc(t.title) + '<em class="trip-st">（' + esc(t.statusLabel) + '）</em></span>' +
        '<span class="mc-short">' + esc(t.title.slice(0, 4)) + '</span></label>').join('');
      paintHotelLink();
    }
    function paintHotelLink() {
      const box = $('lgHotelLink');
      if (!box) return;
      const show = st.kind === 'expense' && !!st.single.tripId && isStayCat(st.cat, st.sub);
      box.hidden = !show;
      if (!show) { st.single.hotelId = ''; return; }
      const list = (window.Travel && window.Travel.hotelsOf) ? window.Travel.hotelsOf(st.single.tripId) : [];
      if (!list.some(h => h.id === st.single.hotelId) && st.single.hotelId !== '__new') st.single.hotelId = '';
      const chip = (v, label, extra) =>
        '<button type="button" class="sub-chip' + (st.single.hotelId === v ? ' on' : '') + '" data-hotel="' + esc(v) + '">' +
        esc(label) + '</button>';
      $('lgHotelChips').innerHTML =
        chip('', '不关联') +
        list.map(h => chip(h.id, h.name)).join('') +
        chip('__new', '＋ 新建');
      $('lgHotelName').hidden = st.single.hotelId !== '__new';
    }
    $('lgTripLinks').addEventListener('change', e => {
      const cb = e.target.closest('input[data-trip]');
      if (!cb) return;
      st.single.tripId = cb.checked ? cb.dataset.trip : '';
      if (!cb.checked) st.single.hotelId = '';
      // 最多归入一个旅行
      mask.querySelectorAll('#lgTripLinks input[data-trip]').forEach(x => { x.checked = x === cb && cb.checked; });
      paintHotelLink();
    });
    $('lgHotelChips').addEventListener('click', e => {
      const b = e.target.closest('[data-hotel]');
      if (!b) return;
      st.single.hotelId = b.dataset.hotel;
      paintHotelLink();
      const nameInp = $('lgHotelName');
      if (st.single.hotelId === '__new' && !nameInp.value) {
        nameInp.value = st.single.note || st.single.remark || '';
        st.single.hotelName = nameInp.value.trim();
      }
      if (st.single.hotelId === '__new') nameInp.focus();
    });
    $('lgHotelName').oninput = e => { st.single.hotelName = e.target.value.trim(); };
    const attachTravel = (rec) => {
      if (!window.Travel || !window.Travel.attachRecord) return;
      window.Travel.attachRecord(
        { id: rec.id, category: rec.category, sub: rec.sub, amount: rec.amount, date: rec.date, note: rec.note, remark: rec.remark },
        { tripId: st.single.tripId, hotelId: st.single.hotelId, hotelName: st.single.hotelName }
      );
    };
    paintTripLinks();

    /* ---------- 分类栏 ---------- */
    const paintRail = () => {
      const list = cats.filter(c => kindOf(c.name) === st.kind);
      const grid = $('lgCatGrid');
      grid.innerHTML = list.length
        ? list.map(c => '<button type="button" class="cat-chip' + (c.name === st.cat ? ' on' : '') + '" data-cat="' + quote(c.name) + '">' + this.hpIcon(c.name) + '<span>' + quote(c.name) + '</span></button>').join('')
        : '<div class="lg-muted">暂无该类目</div>';
      const cnt = $('lgCatCount');
      if (cnt) cnt.textContent = list.length + ' 个';
      const subs = subsOf(st.cat);
      $('lgSubChips').innerHTML = subs.length
        ? subs.map(s => '<button type="button" class="sub-chip' + (s === st.sub ? ' on' : '') + '" data-sub="' + quote(s) + '">' + quote(s) + '</button>').join('')
        : '<span class="lg-muted">无小类</span>';
      // 手机端：大类 / 小类改用原生下拉，点按面积更大、不会横向滚出屏幕
      const catSel = $('lgCatSel'), subSel = $('lgSubSel');
      if (catSel) {
        catSel.innerHTML = list.map(c => '<option value="' + quote(c.name) + '">' + quote(c.name) + '</option>').join('');
        catSel.value = st.cat;
      }
      if (subSel) {
        subSel.innerHTML = subs.length
          ? subs.map(s => '<option value="' + quote(s) + '">' + quote(s) + '</option>').join('')
          : '<option value="">无小类</option>';
        subSel.value = st.sub;
        subSel.disabled = !subs.length;
      }
      mask.querySelectorAll('#lgTypeSwitch [data-kind]').forEach(b => b.classList.toggle('on', b.dataset.kind === st.kind));
      const kt = $('lgKindTag');
      if (kt) kt.textContent = st.kind === 'income' ? '收入' : '支出';
      // 分类变了：住宿类才显示「关联住宿」，收入则隐藏旅行勾选
      paintTripLinks();
    };
    $('lgTypeSwitch').onclick = e => {
      const b = e.target.closest('[data-kind]');
      if (!b || b.dataset.kind === st.kind) return;
      const k = b.dataset.kind;
      const c = cats.find(x => kindOf(x.name) === k);
      if (!c) return this.toast('该账本没有' + (k === 'income' ? '收入' : '支出') + '分类', 'err');
      st.kind = k;
      st.cat = c.name;
      st.sub = subsOf(c.name)[0] || '';
      paintRail();
    };
    $('lgCatGrid').onclick = e => {
      const b = e.target.closest('[data-cat]');
      if (!b) return;
      st.cat = b.dataset.cat;
      st.sub = subsOf(st.cat)[0] || '';
      st.kind = kindOf(st.cat);
      paintRail();
    };
    $('lgSubChips').onclick = e => {
      const b = e.target.closest('[data-sub]');
      if (!b) return;
      st.sub = b.dataset.sub;
      paintRail();
    };
    const catSelEl = $('lgCatSel'), subSelEl = $('lgSubSel');
    if (catSelEl) catSelEl.onchange = e => {
      st.cat = e.target.value;
      st.sub = subsOf(st.cat)[0] || '';
      st.kind = kindOf(st.cat);
      paintRail();
    };
    if (subSelEl) subSelEl.onchange = e => {
      if (e.target.value) st.sub = e.target.value;
    };

    /* ---------- 日期 ---------- */
    const dateInputs = [$('lgDate'), $('lgListDate')].filter(Boolean);
    dateInputs.forEach(inp => {
      inp.onclick = () => this.openCalendar(inp);
      inp.addEventListener('change', () => {
        const d = inp.dataset.date;
        if (!d) return;
        st.date = d;
        dateInputs.forEach(x => { x.dataset.date = d; x.value = d; });
        const eb = $('lgDateEyebrow');
        if (eb) eb.textContent = d + ' · ' + wd(d);
      });
    });

    /* ---------- 通用绘制 ---------- */
    const paintTagChips = (box, tags, onDel) => {
      if (!box) return;
      box.innerHTML = tags.length
        ? tags.map(t => '<span class="tag-chip"><span class="emo">' + goodsTagEmoji(t) + '</span>' + esc(goodsTagShort(t)) + '<button type="button" data-deltag="' + esc(t) + '" title="移除">✕</button></span>').join('')
        : '<span class="lg-muted">暂无标签</span>';
      box.onclick = e => {
        const b = e.target.closest('[data-deltag]');
        if (b) onDel(b.dataset.deltag);
      };
    };
    const paintStatusChips = (box, current, onPick) => {
      if (!box) return;
      box.innerHTML = WISH_STATUS_LIST.map(x => '<button type="button" class="status-chip' + (x.key === current ? ' on' : '') + '" data-status="' + esc(x.key) + '">' + esc(x.key) + '</button>').join('');
      box.onclick = e => {
        const b = e.target.closest('[data-status]');
        if (b) onPick(b.dataset.status);
      };
    };
    const icoUp = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/></svg>';
    const icoLink = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/></svg>';
    const paintImgs = (box, imgs, repaint) => {
      if (!box) return;
      box.innerHTML = imgs.map((src, i) => '<div class="img-tile"><img src="' + quote(this.thumbUrl(src, 200)) + '" alt=""><button type="button" data-del="' + i + '" title="删除这张">✕</button></div>').join('') +
        '<button type="button" class="img-add" data-add="up">' + icoUp + '<small>上传</small></button>' +
        '<button type="button" class="img-add" data-add="link">' + icoLink + '<small>链接</small></button>';
      box.onclick = async e => {
        const del = e.target.closest('[data-del]');
        if (del) { imgs.splice(Number(del.dataset.del), 1); repaint(); return; }
        const add = e.target.closest('[data-add]');
        if (!add) return;
        if (add.dataset.add === 'up') {
          if (Store.missingCol('records', 'images')) return this.toast('请先到设置页补一次建表 SQL（补 images 列）');
          this.toast('图片处理中…');
          const added = await this.pickImages();
          if (!added.length) return;
          imgs.push(...added);
          repaint();
          this.toast('已添加 ' + added.length + ' 张图片', 'ok');
        } else {
          const next = await this.promptImageLink(imgs);
          if (!next) return;
          imgs.length = 0;
          imgs.push(...next);
          repaint();
          this.toast('已添加图片链接', 'ok');
        }
      };
    };

    /* ---------- 气泡定位 / 关闭 ---------- */
    const placePop = (pop, anchor) => {
      const r = anchor.getBoundingClientRect();
      const pw = pop.offsetWidth, ph = pop.offsetHeight;
      const below = r.bottom + 8 + ph <= window.innerHeight - 8 || r.top - ph - 8 <= 8;
      pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 8)) + 'px';
      pop.style.top = (below ? Math.min(r.bottom + 8, window.innerHeight - ph - 8) : r.top - ph - 8) + 'px';
    };
    const bindPopOutside = (pop, anchor) => {
      const anchorEl = typeof anchor === 'function' ? anchor : () => anchor;
      const close = ev => {
        if (pop.contains(ev.target) || anchorEl().contains(ev.target)) return;
        closePops();
      };
      const key = ev => { if (ev.key === 'Escape') closePops(); };
      setTimeout(() => {
        document.addEventListener('pointerdown', close, true);
        document.addEventListener('keydown', key, true);
      }, 0);
      pops.push({ el: pop, off: () => {
        document.removeEventListener('pointerdown', close, true);
        document.removeEventListener('keydown', key, true);
      } });
    };
    const openTagPicker = (anchor, get, set) => {
      closePops();
      const pop = document.createElement('div');
      pop.className = 'wish-pop lg-pop';
      pop.innerHTML = '<div class="wp-title">标签（可多选）</div><div class="tag-picker">' + this.goodsTagPickerHTML() + '</div>';
      document.body.appendChild(pop);
      pop.querySelectorAll('.tag-opt input').forEach(i => { i.checked = get().includes(i.value); });
      pop.addEventListener('change', e => {
        const t = e.target.value;
        if (!t) return;
        const cur = get().slice();
        const next = e.target.checked ? normGoodsTags(cur.concat(t)) : cur.filter(x => x !== t);
        set(next);
      });
      placePop(pop, anchor);
      bindPopOutside(pop, anchor);
    };
    /* ---------- 单笔：好物区 ---------- */
    // 平台恢复为纯手动输入，不再用标签
    const platInput = $('lgGiPlat');
    if (platInput) {
      platInput.value = st.single.platform || '';
      platInput.addEventListener('input', () => { st.single.platform = platInput.value.trim(); });
    }
    const paintSingleGood = () => {
      const f = st.single;
      $('lgGood').hidden = !f.fav;
      $('lgFav').classList.toggle('on', f.fav);
      $('lgFav').setAttribute('aria-checked', f.fav ? 'true' : 'false');
      // 规格不依赖「存入好物仓库」，普通支出也能填
      const spec = $('lgGiSpec');
      if (spec && document.activeElement !== spec) spec.value = f.spec;
      if (!f.fav) return;
      paintTagChips($('lgGiTags'), f.tags, t => {
        f.tags = f.tags.filter(x => x !== t);
        paintSingleGood();
      });
      paintStatusChips($('lgGiStatus'), f.status, s => {
        f.status = s;
        paintSingleGood();
      });
      paintImgs($('lgGiImgs'), f.imgs, paintSingleGood);
    };
    $('lgFav').onclick = () => {
      st.single.fav = !st.single.fav;
      paintSingleGood();
      paintTotals();
    };
    $('lgGiTagAdd').onclick = e => {
      openTagPicker(e.currentTarget, () => st.single.tags, next => {
        st.single.tags = next;
        paintSingleGood();
      });
    };
    $('lgGiSpec').addEventListener('input', e => { st.single.spec = e.target.value; });
    $('lgRental').addEventListener('change', e => { st.single.rental = e.target.checked; });

    /* ---------- 单笔：金额 / 描述 / 备注 ---------- */
    $('lgAmt').addEventListener('input', e => {
      st.single.amount = e.target.value;
      paintTotals();
    });
    $('lgNote').addEventListener('input', e => { st.single.note = e.target.value; });
    const rem = $('lgRemark');
    const noteExpand = $('lgNoteExpand');
    const fitRemark = () => {
      rem.style.height = 'auto';
      const h = rem.scrollHeight;
      rem.style.height = Math.min(168, Math.max(24, h)) + 'px';
      noteExpand.hidden = h <= 172;
    };
    rem.addEventListener('input', () => {
      st.single.remark = rem.value;
      fitRemark();
    });
    const openNotePop = anchor => {
      closePops();
      const pop = document.createElement('div');
      pop.className = 'lg-note-pop lg-pop show';
      pop.innerHTML = '<div class="np-head"><span>备注</span><span class="np-count" id="lgNpCount">0 字</span></div>' +
        '<textarea placeholder="写多长都可以，保存后完整保留"></textarea>' +
        '<div class="np-foot"><span>Ctrl / ⌘ + Enter 完成</span><button type="button" class="btn-primary" data-done>完成</button></div>';
      document.body.appendChild(pop);
      const ta = pop.querySelector('textarea');
      const cnt = pop.querySelector('#lgNpCount');
      ta.value = st.single.remark;
      const sync = () => { cnt.textContent = ta.value.length + ' 字'; };
      sync();
      ta.addEventListener('input', () => {
        st.single.remark = ta.value;
        rem.value = ta.value;
        fitRemark();
        sync();
      });
      ta.addEventListener('keydown', e => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); closePops(); }
      });
      pop.querySelector('[data-done]').onclick = () => closePops();
      placePop(pop, anchor);
      bindPopOutside(pop, anchor);
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    };
    noteExpand.onclick = e => openNotePop(e.currentTarget);

    /* ---------- 评分（负向 + 半星） ---------- */
    const paintStars = () => {
      const v = st.single.rating;
      const neg = st.single.neg && v > 0;
      const box = $('lgRateStars');
      box.classList.toggle('neg', neg);
      box.innerHTML = [0, 1, 2, 3, 4].map(i => {
        const fill = Math.max(0, Math.min(1, v - i)) * 100;
        return '<button type="button" class="rstar" data-i="' + i + '" style="--p:' + fill + '%" aria-label="第' + (i + 1) + '颗星">★</button>';
      }).join('');
      const sign = $('lgRateSign');
      sign.textContent = neg ? '负向' : '正向';
      sign.classList.toggle('neg', neg);
      $('lgRateVal').textContent = v ? (neg ? '−' : '') + v.toFixed(1) + ' 星' : '未评分';
    };
    $('lgRateStars').onclick = e => {
      const b = e.target.closest('[data-i]');
      if (!b) return;
      const i = Number(b.dataset.i);
      const r = b.getBoundingClientRect();
      const half = (e.clientX - r.left) < r.width / 2;
      st.single.rating = i + (half ? 0.5 : 1);
      paintStars();
    };
    $('lgRateSign').onclick = () => {
      st.single.neg = !st.single.neg;
      paintStars();
    };
    $('lgRateClear').onclick = () => {
      st.single.rating = 0;
      st.single.neg = false;
      paintStars();
    };

    /* ---------- 清单 ---------- */
    const paintTotals = () => {
      let total = 0, count = 0, goods = 0;
      if (st.mode === 'single') {
        const a = parseFloat(st.single.amount) || 0;
        total = a;
        count = a > 0 ? 1 : 0;
        if (st.single.fav && a > 0) goods = 1;
      } else {
        st.rows.forEach(r => {
          const a = (parseFloat(r.price) || 0) * (parseFloat(r.qty) || 0);
          total += a;
          if (a > 0 || String(r.title).trim()) count++;
          if (r.wish && a > 0) goods++;
        });
      }
      $('lgTotal').textContent = fmtMoney(total);
      $('lgTotalSub').textContent = total > 0 ? (count > 1 ? count + ' 笔' : '') + (goods ? (count > 1 ? ' · ' : '') + goods + ' 件好物' : '') : '';
      const lc = $('lgListCount');
      if (lc) lc.textContent = st.rows.filter(r => String(r.title).trim() || parseFloat(r.price)).length + ' 行';
      $('lgSave').textContent = continuous ? '保存并继续' : ((editRec || editList) ? '保存修改' : '保存');
    };
    const wishIco = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5h12a1 1 0 0 1 1 1V21l-7-4.2L5 21V4.5a1 1 0 0 1 1-1Z"/></svg>';
    const paintWishStrip = () => {
      const strip = $('lgWishStrip');
      if (!strip) return;
      const wishes = st.rows.filter(r => r.wish);
      strip.innerHTML = wishes.length
        ? wishes.map((r, i) => '<button type="button" class="ws-chip' + (r.id === st.drawer ? ' on' : '') + '" data-wish="' + r.id + '"><span class="ws-idx">' + String(i + 1).padStart(2, '0') + '</span><span class="ws-name">' + quote(r.title || '未命名') + '</span></button>').join('')
        : '<span class="lg-muted">还没有好物行</span>';
      strip.onclick = e => {
        const b = e.target.closest('[data-wish]');
        if (b) openDrawer(Number(b.dataset.wish));
      };
    };
    const amountOf = r => (parseFloat(r.price) || 0) * (parseFloat(r.qty) || 0);
    const catPillHTML = r => '<span>' + quote(r.cat) + '</span><i>' + quote(r.sub || '—') + '</i>'
      + (r.rental ? '<em class="cat-rent" title="归入出租屋账本">🏠</em>' : '');
    const renderRows = () => {
      const tb = $('lgRows');
      if (!tb) return;
      tb.innerHTML = st.rows.map((r, i) => '<tr data-row="' + r.id + '"' + (r.wish ? ' class="good"' : '') + '>' +
        '<td class="idx">' + String(i + 1).padStart(2, '0') + '</td>' +
        '<td><input class="cell-input title" data-f="title" value="' + quote(r.title) + '" placeholder="物品名称" autocomplete="off"></td>' +
        '<td><button type="button" class="cat-pill" data-act="cat">' + catPillHTML(r) + '</button></td>' +
        '<td><div class="price-wrap">¥<input class="cell-input num" data-f="price" inputmode="decimal" value="' + quote(r.price) + '" placeholder="0"></div></td>' +
        '<td><input class="cell-input qty" data-f="qty" inputmode="numeric" value="' + quote(r.qty) + '" placeholder="1"></td>' +
        '<td class="amount-cell">' + fmtMoney(amountOf(r)) + '</td>' +
        '<td><input class="cell-input note" data-f="spec" value="' + quote(r.spec) + '" placeholder="颜色 / 尺寸" autocomplete="off"></td>' +
        '<td><button type="button" class="wish-pill' + (r.wish ? ' on' : '') + '" data-act="wish" title="存入好物仓库">' + wishIco + '好物</button></td>' +
        '<td><button type="button" class="row-del" data-act="del" title="删除这一行">✕</button></td>' +
        '</tr>').join('');
      paintTotals();
      paintWishStrip();
    };
    const tb = $('lgRows');
    tb.addEventListener('input', e => {
      const tr = e.target.closest('tr[data-row]');
      if (!tr) return;
      const f = e.target.dataset.f;
      if (!f) return;
      const row = st.rows.find(r => r.id === Number(tr.dataset.row));
      if (!row) return;
      row[f] = e.target.value;
      if (f === 'price' || f === 'qty') {
        const cell = tr.querySelector('.amount-cell');
        if (cell) cell.textContent = fmtMoney(amountOf(row));
        paintTotals();
      }
      if (f === 'title') paintWishStrip();
    });
    tb.addEventListener('click', e => {
      const tr = e.target.closest('tr[data-row]');
      if (!tr) return;
      const row = st.rows.find(r => r.id === Number(tr.dataset.row));
      if (!row) return;
      const hit = e.target.closest('[data-act]');
      if (!hit) return;
      const act = hit.dataset.act;
      if (act === 'cat') openRowCat(hit, row);
      else if (act === 'wish') { row.wish = true; renderRows(); openDrawer(row.id); }
      else if (act === 'del') {
        st.rows = st.rows.filter(x => x !== row);
        if (!st.rows.length) st.rows.push(newRow());
        if (st.drawer === row.id) closeDrawer();
        renderRows();
      }
    });
    $('lgAddRow').onclick = () => {
      st.rows.push(newRow());
      renderRows();
      const inputs = $('lgRows').querySelectorAll('tr:last-child .cell-input');
      if (inputs[0]) inputs[0].focus();
    };

    /* 单行分类气泡 */
    const openRowCat = (anchor, row) => {
      closePops();
      let anchorEl = anchor;
      const pop = document.createElement('div');
      pop.className = 'lg-cat-pop show lg-pop';
      const paint = () => {
        pop.innerHTML = '<div class="cp-head">分类<em>' + (kindOf(row.cat) === 'income' ? '收入' : '支出') + '</em><button type="button" class="icon-btn" data-x title="关闭">✕</button></div>' +
          '<div class="cp-body">' +
          '<div class="cp-label">大类</div><div class="cp-grid">' + cats.map(c => '<button type="button" class="cp-chip' + (c.name === row.cat ? ' on' : '') + '" data-c="' + quote(c.name) + '">' + this.hpIcon(c.name) + '<span>' + quote(c.name) + '</span></button>').join('') + '</div>' +
          '<div class="cp-label">小类</div><div class="cp-chips">' + (subsOf(row.cat).map(s => '<button type="button" class="cp-sub' + (s === row.sub ? ' on' : '') + '" data-s="' + quote(s) + '">' + quote(s) + '</button>').join('') || '<span class="lg-muted">无小类</span>') + '</div>' +
          '<div class="cp-divider"></div>' +
          '<div class="cp-rent"><div>归入出租屋<small>这笔不计入日常生活账</small></div><button type="button" class="switch-btn' + (row.rental ? ' on' : '') + '" data-rent title="归入出租屋"><i></i></button></div>' +
          '</div>';
      };
      paint();
      document.body.appendChild(pop);
      placePop(pop, anchor);
      // 选完大类 / 小类都留在气泡里，方便继续选小类或切换「归入出租屋」；
      // 只有点击气泡外的空位（或 ✕）才关闭。
      const syncAnchor = () => {
        const tr = $('lgRows').querySelector('tr[data-row="' + row.id + '"]');
        const next = tr && tr.querySelector('[data-act="cat"]');
        if (next) { anchorEl = next; placePop(pop, anchorEl); }
      };
      pop.addEventListener('click', e => {
        if (e.target.closest('[data-x]')) return closePops();
        const c = e.target.closest('[data-c]');
        if (c) {
          row.cat = c.dataset.c;
          if (!subsOf(row.cat).includes(row.sub)) row.sub = '';
          renderRows();
          paint();
          syncAnchor();
          return;
        }
        const s = e.target.closest('[data-s]');
        if (s) {
          row.sub = s.dataset.s;
          renderRows();
          paint();
          syncAnchor();
          return;
        }
        if (e.target.closest('[data-rent]')) {
          row.rental = !row.rental;
          const tr = $('lgRows').querySelector('tr[data-row="' + row.id + '"]');
          const pill = tr && tr.querySelector('.cat-pill');
          if (pill) pill.innerHTML = catPillHTML(row);
          paint();
        }
      });
      bindPopOutside(pop, () => anchorEl);
    };

    /* ---------- 好物抽屉 ---------- */
    const closeDrawer = () => {
      st.drawer = null;
      root.classList.remove('drawer-open');
      modal.classList.remove('drawer-open');
      paintWishStrip();
    };
    const openDrawer = id => {
      const row = st.rows.find(r => r.id === id);
      if (!row) return;
      st.drawer = id;
      root.classList.add('drawer-open');
      modal.classList.add('drawer-open');
      renderDrawer();
    };
    const renderDrawer = () => {
      const row = st.rows.find(r => r.id === st.drawer);
      if (!row) return closeDrawer();
      $('lgInspName').textContent = row.title || row.cat || '好物';
      paintWishStrip();
      const body = $('lgInspBody');
      const amount = amountOf(row);
      body.innerHTML =
        '<div class="good-summary">' +
          '<div class="lg-thumb">' + (row.imgs.length ? '<img src="' + quote(this.thumbUrl(row.imgs[0], 200)) + '" alt="">' : '🛍') + '</div>' +
          '<div class="meta"><b>' + quote(row.title || '未命名好物') + '</b><span>' + fmtMoney(amount) + (Number(row.qty) > 1 ? ' · ×' + Number(row.qty) : '') + '</span></div>' +
          '<div class="gs-actions"><button type="button" class="mini-link danger" id="lgDrUnwish">移出好物</button></div>' +
        '</div>' +
        '<div class="insp-field"><div class="insp-label">使用状态</div><div class="status-chips" id="lgDrStatus"></div></div>' +
        '<div class="insp-field"><div class="insp-label">标签</div><div class="tag-chips" id="lgDrTags"></div><button type="button" class="add-tag-btn" id="lgDrTagAdd">＋ 添加标签</button></div>' +
        '<div class="insp-field"><div class="insp-label">购买平台</div><input class="insp-input" id="lgDrPlat" type="text" maxlength="20" placeholder="如 淘宝 / 京东" autocomplete="off"></div>' +
        '<div class="insp-field"><div class="insp-label">规格</div><input class="insp-input" id="lgDrSpec" type="text" maxlength="40" placeholder="如 180×60cm / 黑色 M"></div>' +
        '<div class="insp-field"><div class="insp-label">备注</div><textarea class="insp-input" id="lgDrRemark" rows="2" placeholder="选填"></textarea></div>' +
        '<div class="insp-field"><div class="insp-label">图片 <em>' + row.imgs.length + '</em></div><div class="thumb-grid" id="lgDrImgs"></div></div>';

      paintStatusChips(body.querySelector('#lgDrStatus'), row.status, s => {
        row.status = s;
        renderDrawer();
      });
      paintTagChips(body.querySelector('#lgDrTags'), row.tags, t => {
        row.tags = row.tags.filter(x => x !== t);
        renderDrawer();
      });
      body.querySelector('#lgDrTagAdd').onclick = e => {
        openTagPicker(e.currentTarget, () => row.tags, next => {
          row.tags = next;
          renderDrawer();
        });
      };
      const plat = body.querySelector('#lgDrPlat');
      plat.value = row.platform || '';
      plat.addEventListener('input', () => { row.platform = plat.value.trim(); });
      const spec = body.querySelector('#lgDrSpec');
      spec.value = row.spec || '';
      spec.addEventListener('input', () => {
        row.spec = spec.value;
        const cell = mask.querySelector('tr[data-row="' + row.id + '"] [data-f="spec"]');
        if (cell) cell.value = spec.value;
      });
      const ta = body.querySelector('#lgDrRemark');
      ta.value = row.remark || '';
      const fit = () => {
        ta.style.height = 'auto';
        ta.style.height = Math.min(120, Math.max(42, ta.scrollHeight)) + 'px';
      };
      ta.addEventListener('input', () => {
        row.remark = ta.value;
        fit();
      });
      fit();
      paintImgs(body.querySelector('#lgDrImgs'), row.imgs, renderDrawer);
      body.querySelector('#lgDrUnwish').onclick = () => {
        row.wish = false;
        closeDrawer();
        renderRows();
      };
    };
    $('lgInspClose').onclick = () => closeDrawer();

    /* ---------- 模式切换 ---------- */
    // 清单里的某一笔：两个标签都有内容——单笔显示这一笔，清单显示整张清单
    const dualEdit = !!(editRec && editList);
    const setMode = m => {
      st.mode = m;
      root.classList.toggle('list-mode', m === 'list');
      modal.classList.toggle('list-mode', m === 'list');
      $('lgPaneSingle').hidden = m !== 'single';
      $('lgPaneList').hidden = m !== 'list';
      mask.querySelectorAll('#lgModeSwitch [data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === m));
      if (dualEdit) {
        // 单笔页沿用被点那一笔的分类，清单页沿用清单首行，避免保存到错误分类
        const src = m === 'single' ? editRec : editList[0];
        if (src) {
          st.cat = src.category || st.cat;
          st.sub = src.sub || '';
          st.kind = kindOf(st.cat);
          paintRail();
        }
        const t = $('lgTitle');
        if (t) t.textContent = m === 'list' ? '编辑清单' : '编辑账单';
      }
      if (m === 'list') renderRows();
      else closeDrawer();
      paintTotals();
    };
    $('lgModeSwitch').onclick = e => {
      const b = e.target.closest('[data-mode]');
      if (!b || b.dataset.mode === st.mode) return;
      setMode(b.dataset.mode);
    };

    /* ---------- 保存 ---------- */
    const saveSingle = () => {
      const f = st.single;
      const amount = Math.round((parseFloat(f.amount) || 0) * 100) / 100;
      // 允许负数（理财 / 收入冲减等场景），只拦非法值和 0
      if (!amount || !isFinite(amount)) {
        this.toast('请输入正确金额', 'err');
        $('lgAmt').focus();
        return false;
      }
      let since = '';
      if (f.fav) {
        // 编辑时状态没变就沿用原来的「已陪伴」起始日，避免每次改金额都重置成今天
        const keepSince = editRec && editRec.favorite && String(editRec.status || '') === String(f.status || '');
        if (keepSince) since = editRec.status_since || '';
        else if (f.status === '未使用') since = '';
        else if (f.status === '已弃用' || f.status === '已磬用') since = fmtWishSince(todayStr(), 1, amount);
        else since = todayStr();
      }
      const payload = {
        ledger_id: ledgerId, category: st.cat, sub: st.sub, amount,
        note: String(f.note || '').trim(),
        remark: String(f.remark || '').trim(),
        favorite: f.fav,
        tags: f.fav ? f.tags.slice() : [],
        rental: f.rental,
        images: f.fav ? f.imgs.slice() : [],
        purchase_platform: f.platform || '',
        attribute: String(f.spec || '').trim(),
        rating: this.encodeRating(f.rating, f.neg),
        date: st.date, image: null, kind: kindOf(st.cat),
        status: f.fav ? f.status : '',
        status_since: f.fav ? since : ''
      };
      if (editRec) {
        const patch = { ...payload };
        delete patch.image;
        // 图片还没拉下来就不写 images，免得把云端已有图片覆盖成空
        if (editRec._imgLoaded !== true) delete patch.images;
        Store.update('records', editRec.id, patch).then(() => {
          const rec = this.state.records.find(x => x.id === editRec.id);
          if (rec) Object.assign(rec, patch);
          attachTravel({ id: editRec.id, category: st.cat, sub: st.sub, amount, date: st.date, note: payload.note, remark: payload.remark });
          this.touchQuickMru(st.cat, st.sub);
          this.refreshQuickBar(ledgerId);
          this._cacheSnapshot();
          this.refreshCurrentView();
          this.closeModal();
          this.toast('已保存修改', 'ok');
        }).catch(e => this.toast('保存失败：' + ((e && e.message) || e), 'err'));
        return true;
      }
      const savedRec = this.optimisticAdd(payload);
      attachTravel(savedRec);
      this.touchQuickMru(st.cat, st.sub);
      this.refreshQuickBar(ledgerId);
      if (continuous) {
        st.single.tripId = '';
        st.single.hotelId = '';
        st.single.hotelName = '';
        st.single.amount = '';
        st.single.note = '';
        st.single.remark = '';
        st.single.fav = false;
        st.single.rental = false;
        st.single.rating = 0;
        st.single.neg = false;
        st.single.tags = [];
        st.single.platform = '';
        st.single.spec = '';
        st.single.imgs = [];
        st.single.status = '使用中';
        $('lgAmt').value = '';
        $('lgNote').value = '';
        rem.value = '';
        fitRemark();
        paintSingleGood();
        paintStars();
        paintTripLinks();
        paintTotals();
        $('lgAmt').focus();
        this.toast('已保存，可继续记下一笔', 'ok');
        return true;
      }
      this.closeModal();
      this.toast('已记账 ' + fmtMoney(amount), 'ok');
      return true;
    };
    const saveList = () => {
      const valid = [];
      for (let i = 0; i < st.rows.length; i++) {
        const r = st.rows[i];
        const price = parseFloat(r.price) || 0;
        if (!price && !String(r.title).trim()) continue;
        if (!price || !isFinite(price)) {
          this.toast('第 ' + (i + 1) + ' 行还没有单价', 'err');
          return false;
        }
        valid.push(r);
      }
      if (!valid.length) {
        this.toast('至少填写一行明细', 'err');
        return false;
      }
      const isEditList = !!editList;
      const listId = isEditList ? (editList[0].list_id || uid()) : uid();
      const listTitle = String(st.listTitle || '').trim() || '未命名清单';
      const updates = [];
      if (!isEditList && this._listSchemaOk === false) {
        this.toast('云端缺少 list_id/list_title 两列，本次清单只能按单笔保存；请到设置页重新执行一次建表 SQL', 'err');
      }
      let total = 0;
      valid.forEach(r => {
        const price = Math.round((parseFloat(r.price) || 0) * 100) / 100;
        const qty = Math.max(1, Math.round(parseFloat(r.qty) || 1));
        const amount = Math.round(price * qty * 100) / 100;
        total += amount;
        const orig = r._orig || null;
        let since = '';
        if (r.wish) {
          const keepSince = orig && orig.favorite && String(orig.status || '') === String(r.status || '');
          if (keepSince) since = orig.status_since || '';
          else if (r.status === '未使用') since = '';
          else if (r.status === '已弃用' || r.status === '已磬用') since = fmtWishSince(todayStr(), 1, amount);
          else since = todayStr();
        }
        const payload = {
          ledger_id: ledgerId, category: r.cat, sub: r.sub, amount,
          note: String(r.title).trim() + (qty > 1 ? '（×' + qty + '）' : ''),
          remark: String(r.remark || '').trim(),
          favorite: r.wish,
          tags: r.wish ? r.tags.slice() : [],
          rental: r.rental,
          images: r.wish ? r.imgs.slice() : [],
          purchase_platform: r.platform || '',
          attribute: String(r.spec || '').trim(),
          rating: orig ? (Number(orig.rating) || 0) : 0,
          date: st.date, image: null, kind: kindOf(r.cat),
          status: r.wish ? r.status : '',
          status_since: r.wish ? since : '',
          list_id: listId, list_title: listTitle
        };
        if (orig) {
          const patch = { ...payload };
          delete patch.image;
          // 图片没加载出来就别回写；取消好物时则要清空
          if (r.wish && orig._imgLoaded !== true) delete patch.images;
          updates.push({ id: orig.id, patch });
        } else {
          this.optimisticAdd(payload);
        }
        this.touchQuickMru(r.cat, r.sub);
      });
      this.refreshQuickBar(ledgerId);
      if (isEditList) {
        // 被删掉的行同步删记录；其余逐条更新（标题改动作用于整张清单）
        const kept = new Set(valid.filter(r => r.recId).map(r => r.recId));
        editList.forEach(x => { if (!kept.has(x.id)) this.optimisticRemove(x.id); });
        Promise.all(updates.map(u => Store.update('records', u.id, u.patch).then(() => {
          const rec = this.state.records.find(x => x.id === u.id);
          if (rec) Object.assign(rec, u.patch);
        }))).then(() => {
          this._cacheSnapshot();
          this.refreshCurrentView();
          this.closeModal();
          this.toast('已保存清单修改 · 合计 ' + fmtMoney(total), 'ok');
        }).catch(e => this.toast('保存失败：' + ((e && e.message) || e), 'err'));
        return true;
      }
      if (continuous) {
        st.rows = [newRow()];
        closeDrawer();
        renderRows();
        this.toast('已记 ' + valid.length + ' 笔，可继续下一张清单', 'ok');
        return true;
      }
      this.closeModal();
      this.toast('已记 ' + valid.length + ' 笔 · 合计 ' + fmtMoney(total), 'ok');
      return true;
    };
    $('lgSave').onclick = () => {
      closePops();
      if (st.mode === 'single') saveSingle();
      else saveList();
    };
    // 编辑态保留删除：清单页删整张清单，单笔页删这一笔
    const delBtn = $('lgDelete');
    if (delBtn) delBtn.onclick = async () => {
      const wholeList = st.mode === 'list' && !!editList;
      const targets = wholeList ? editList : (editRec ? [editRec] : []);
      if (!targets.length) return;
      const msg = wholeList
        ? '删除后不可恢复。确定删除整张清单（共 ' + targets.length + ' 笔）吗？'
        : '删除后不可恢复。确定删除这笔账单吗？';
      if (!await this.confirmDialog('删除记录', msg)) return;
      targets.forEach(t => this.optimisticRemove(t.id));
      this.closeModal();
      this.toast(wholeList ? '已删除整张清单' : '已删除这笔账单', 'ok');
    };
    $('lgAmt').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); closePops(); saveSingle(); }
    });
    root.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        closePops();
        if (st.mode === 'single') saveSingle();
        else saveList();
      }
    });

    /* ---------- 初始绘制 ---------- */
    $('lgAmt').value = st.single.amount;
    $('lgNote').value = st.single.note;
    rem.value = st.single.remark;
    if (listTitleEl) listTitleEl.value = st.listTitle;
    if ($('lgRental')) $('lgRental').checked = !!st.single.rental;
    paintRail();
    fitRemark();
    paintSingleGood();
    paintStars();
    paintTotals();
    if (st.mode === 'list') setMode('list');
    // 编辑态：图片列不在轻量查询里，弹窗先出，图片异步补进来
    if (editRec || editList) {
      const recs = [];
      if (editRec) recs.push(editRec);
      if (editList) editList.forEach(r => { if (r.favorite && r !== editRec) recs.push(r); });
      this.ensureImages(recs).then(changed => {
        if (!changed) return;
        if (editRec) { st.single.imgs = this.recImages(editRec); paintSingleGood(); }
        if (editList) {
          st.rows.forEach(row => { if (row._orig) row.imgs = this.recImages(row._orig); });
          renderRows();
          if (st.drawer) renderDrawer();
        }
      }).catch(e => console.warn('图片加载失败', e));
      return;
    }
    setTimeout(() => { const a = $('lgAmt'); if (a) a.focus(); }, 60);
  },

  /* 记账本卡片 → 用「记一笔」工作台打开编辑：单笔显示这一笔，清单显示整张清单 */
  openRecordEditor(rid, ledgerId) {
    const r = this.state.records.find(x => x.id === rid);
    if (!r) return;
    const lid = ledgerId || r.ledger_id;
    if (r.list_id) {
      const rows = this.state.records.filter(x => x.list_id === r.list_id && x.ledger_id === r.ledger_id);
      // 同时带上当前这笔：弹窗里「单笔」标签显示它本身，「清单」标签显示整张清单
      return this.addRecordModal(lid, r.date, null, null, false, false, { record: r, listId: r.list_id, records: rows });
    }
    this.addRecordModal(lid, r.date, null, null, false, false, { record: r });
  },

  /* ---------- 视图：出租屋（主账本中标记了「出租屋」的记录） ---------- */
  /* 固定费用占位卡：还没建对应账单时也列出来，点「设置」带着名称建到待办账单 */
  fixedSlotHTML(name) {
    const meta = RENTAL_META[name] || { emoji: '•', color: '#9A948A' };
    return `
      <div class="bill-card slot">
        <div class="bill-ico" style="background:${meta.color}1F;color:${meta.color}">${meta.emoji}</div>
        <div class="bill-main">
          <div class="bill-name">${esc(name)}<span class="badge badge-gray">未设置</span></div>
          <div class="bill-meta">出租屋固定费用</div>
        </div>
        <div class="bill-acts"><button class="btn btn-primary btn-sm" data-bill-act="new" data-bill-name="${esc(name)}">设置</button></div>
      </div>`;
  },

  renderRental() {
    const el = document.getElementById('view-rental');
    if (this._hideRentalCatTip) this._hideRentalCatTip();
    const lid = this.state.currentLedgerId;
    const scope = this.state.rentalScope || 'month';   // month 本月 / year 本年 / all 总计
    const month = this.state.rentalMonth;
    const curMonth = thisMonth();
    const curYear = String(new Date().getFullYear());
    const rentalRecs = this.recsOf(lid).filter(r => r.rental);

    // 统计范围筛选：本月（可翻月）/ 本年累计 / 全部历史累计
    const scopeRecs = scope === 'all' ? rentalRecs
      : scope === 'year' ? rentalRecs.filter(r => String(r.date || '').slice(0, 4) === curYear)
      : rentalRecs.filter(r => monthOf(r.date) === month);

    // 收入 / 支出 / 结余（按范围）
    let income = 0, expense = 0;
    scopeRecs.forEach(r => {
      const kind = r.kind || this.kindOf(lid, r.category);
      if (kind === 'income') income += Number(r.amount) || 0; else expense += Number(r.amount) || 0;
    });
    const balance = income - expense;
    const scopeName = scope === 'all' ? '总计' : scope === 'year' ? '本年' : '本月';
    const scopeDesc = scope === 'all' ? '全部历史累计'
      : scope === 'year' ? (curYear + ' 年累计')
      : (month.replace('-', ' 年 ') + ' 月');

    // 固定费用 = 待办账单里「出租屋」大类的账单（同一份数据，两边改动同步）
    // 只看「出租屋」分类的待办账单（其它分类的账单不进出租屋页）
    const fixedBills = (this.state.bills || []).filter(b => b.cat === RENTAL_CAT);
    const fixedSt = new Map(fixedBills.map(b => [b.id, billStatus(b, todayStr())]));
    // 房租/水费/电费/燃气费/物业费 五项固定列出：还没建账单的先出占位卡，点「设置」直接建到待办账单里
    const usedFixed = new Set();
    const fixedSlots = RENTAL_FIXED.map(name => {
      const bill = fixedBills.find(x => {
        if (usedFixed.has(x.id)) return false;
        const nm = String(x.name || ''), sb = String(x.sub || '');
        return sb === name || nm === name || (nm && (nm.includes(name) || name.includes(nm)));
      });
      if (bill) usedFixed.add(bill.id);
      return { name, bill: bill || null };
    });
    const fixedCards = fixedSlots.map(s => s.bill
      ? this.billCardHTML(s.bill, fixedSt.get(s.bill.id))
      : this.fixedSlotHTML(s.name)
    // 不在这五项里的出租屋账单（如自建的其他费用）照旧排在后面
    ).concat(fixedBills.filter(b => !usedFixed.has(b.id)).map(b => this.billCardHTML(b, fixedSt.get(b.id))));
    // 合计只算本月有应期的账单（每半年/每年那种本月没到期的计进来会虚高）
    const fixedTotal = fixedBills.reduce((s, b) => {
      const st = fixedSt.get(b.id);
      const inMonth = st && st.dueDate && st.dueDate.slice(0, 7) === thisMonth();
      return s + (inMonth ? (Number(b.preset_amount) || Number(b.paid_amount) || 0) : 0);
    }, 0);
    const fixedHTML = '<div class="bill-list">' + fixedCards.join('') + '</div>';

    // 分类统计（按小类，范围口径）
    const bySub = {};
    const subRecords = {};   // 每个小类下的账单，供悬停浮层展示
    scopeRecs.forEach(r => {
      const k = r.sub || '其他';
      bySub[k] = bySub[k] || { amount: 0, count: 0 };
      bySub[k].amount += Number(r.amount) || 0;
      bySub[k].count += 1;
      (subRecords[k] = subRecords[k] || []).push(r);
    });
    const subRows = Object.keys(bySub).sort((a, b) => bySub[b].amount - bySub[a].amount);
    const subMax = Math.max(...subRows.map(k => bySub[k].amount), 1);
    const donutItems = subRows.map((k, i) => ({
      label: k, value: bySub[k].amount,
      color: (RENTAL_META[k] || {}).color || PALETTE[i % PALETTE.length]
    }));

    // 趋势：总计=历史按月（本年=12 个月，本月=近 6 个月）
    const trendLabels = [], trendData = [];
    const sumMonth = key => rentalRecs.filter(r => monthOf(r.date) === key).reduce((s, r) => s + (Number(r.amount) || 0), 0);
    if (scope === 'all') {
      const months = [...new Set(rentalRecs.map(r => monthOf(r.date)).filter(Boolean))].sort().slice(-24);
      months.forEach(k => { trendLabels.push(k.slice(5).replace('-', ' 月')); trendData.push(sumMonth(k)); });
    } else if (scope === 'year') {
      for (let m = 1; m <= 12; m++) {
        trendLabels.push(m + ' 月');
        trendData.push(sumMonth(curYear + '-' + String(m).padStart(2, '0')));
      }
    } else {
      for (let i = 5; i >= 0; i--) {
        const d = new Date(month.slice(0, 4), Number(month.slice(5, 7)) - 1 - i, 1);
        const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
        trendLabels.push((d.getMonth() + 1) + ' 月');
        trendData.push(sumMonth(key));
      }
    }
    const trendTitle = scope === 'all' ? '历史支出趋势' : scope === 'year' ? '本年支出趋势' : '近 6 个月趋势';

    el.innerHTML = this.pageHeadHTML('rental') + `
      <div class="rental-head">
        <div class="scope-seg" id="rental-scope">
          <button type="button" data-scope="month" class="${scope === 'month' ? 'on' : ''}">本月</button>
          <button type="button" data-scope="year" class="${scope === 'year' ? 'on' : ''}">本年</button>
          <button type="button" data-scope="all" class="${scope === 'all' ? 'on' : ''}">总计</button>
        </div>
        <button class="btn btn-accent" id="rental-add">＋ 记一笔出租屋支出</button>
      </div>
      <div class="grid grid-3" style="margin-bottom:20px">
        <div class="stat-card"><div class="stat-label">${scopeName}支出</div><div class="stat-value expense">${fmtMoney(expense)}</div><div class="stat-foot">${scopeDesc} · ${scopeRecs.length} 笔</div></div>
        <div class="stat-card"><div class="stat-label">记录数</div><div class="stat-value">${scopeRecs.length}</div><div class="stat-foot">${scopeName}出租屋记录</div></div>
        <div class="stat-card"><div class="stat-label">月度固定费用合计</div><div class="stat-value" style="color:var(--accent-deep)">${fmtMoney(fixedTotal)}</div><div class="stat-foot">与待办账单同步</div></div>
      </div>

      <div class="card">
        <div class="card-head">
          <div><div class="card-title">待办账单</div></div>
          <button class="btn btn-primary" id="fixed-add">＋ 添加待办账单</button>
        </div>
        ${fixedHTML}
      </div>

      <div class="grid grid-2" style="margin-bottom:18px;align-items:stretch">
        <div class="card">
          <div class="card-head">
            <div><div class="card-title">分类统计</div><div class="card-sub">${scopeDesc}各分类占比 · 悬停分类查看账单</div></div>
          </div>
          ${subRows.length ? `
            <div class="rental-stat-body">
              <div class="rental-stat-donut"><canvas id="rental-donut" height="240"></canvas></div>
              <div class="cat-chips" id="rental-cat-chips">
                ${subRows.map((k, i) => {
                  const meta = RENTAL_META[k] || {};
                  return `
                  <div class="cat-chip" data-si="${i}" tabindex="0">
                    <div class="cat-chip-top">
                      <span class="cat-chip-name"><i>${meta.emoji || '•'}</i><span>${esc(k)}</span></span>
                      <b>${fmtMoney(bySub[k].amount)}</b>
                    </div>
                    <div class="cat-chip-bar"><span style="width:${Math.max(2, bySub[k].amount / subMax * 100)}%;background:${meta.color || 'var(--primary)'}"></span></div>
                  </div>`;
                }).join('')}
              </div>
            </div>
          ` : `<div class="empty"><p>${scopeName}暂无出租屋支出</p></div>`}
        </div>

        <div class="card">
          <div class="card-head"><div><div class="card-title">${trendTitle}</div><div class="card-sub">出租屋月度支出</div></div></div>
          <div class="chart-box"><canvas id="rental-line" height="180"></canvas></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div class="card-title">出租屋明细</div>
          ${scope === 'month' ? this.monthSwitcherHTML('rentalMonth', month) : `<span style="font-size:12.5px;color:var(--muted)">${scope === 'year' ? curYear + ' 年全部记录' : '全部历史记录'}</span>`}
        </div>
        <div id="rental-recs"></div>
      </div>`;

    // 固定费用卡片：与待办账单同一套交互（填金额 / 已付 / 编辑 / 暂停 / 删除）
    this.bindBillActions(el);
    el.querySelector('#fixed-add').onclick = () => this.openBillModal(null, { cat: RENTAL_CAT });

    el.querySelector('#rental-add').onclick = () => {
      const isCur = month === thisMonth();
      this.addRecordModal(lid, isCur ? todayStr() : month + '-01', RENTAL_CAT, null, true);
    };

    // 统计范围切换：本月 / 本年 / 总计
    el.querySelectorAll('#rental-scope [data-scope]').forEach(b => {
      b.onclick = () => {
        const v = b.dataset.scope;
        if (this.state.rentalScope === v) return;
        this.state.rentalScope = v;
        // 切到「本年/总计」时回到当月，保证固定费用与「记一笔」始终是当月语义
        if (v !== 'month') this.state.rentalMonth = thisMonth();
        this.renderRental();
      };
    });

    const recs = el.querySelector('#rental-recs');
    recs.innerHTML = this.recordsListHTML(lid, month, true, scope);
    this.bindRecordsList(recs, lid);
    if (scope === 'month') {
      const sw = recs.closest('.card').querySelector('.card-head');
      this.bindMonthSwitcher(sw, 'rentalMonth', () => this.renderRental());
    }
    this.enhanceSelects(el);

    if (donutItems.length) Charts.donut(el.querySelector('#rental-donut'), donutItems, scopeName + '合计');
    Charts.line(el.querySelector('#rental-line'), trendLabels, [{ name: '出租屋支出', color: '#A5824C', data: trendData }]);
    this.bindRentalCatHover(el, subRows.map(k => ({
      key: k, recs: subRecords[k] || [], total: bySub[k].amount
    })));
  },

  /* 出租屋分类统计：悬停/聚焦分类 → 浮动账单列表（名称 / 日期 / 金额 / 备注） */
  bindRentalCatHover(root, groups) {
    if (!groups.length) return;
    let tip = this._rentalCatTip;
    if (!tip) {
      tip = this._rentalCatTip = document.createElement('div');
      tip.className = 'cat-tip';
      document.body.appendChild(tip);
    }
    let timer = 0;
    const hide = () => { tip.style.visibility = 'hidden'; tip.style.opacity = '0'; };
    this._hideRentalCatTip = hide;
    tip.onmouseenter = () => clearTimeout(timer);
    tip.onmouseleave = () => { timer = setTimeout(hide, 140); };

    const show = (chip, g) => {
      const recs = g.recs.slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
      tip.innerHTML = `
        <div class="cat-tip-head">
          <span>${(RENTAL_META[g.key] || {}).emoji || '•'} ${esc(g.key)}</span>
          <em>${recs.length} 笔 · ${fmtMoney(g.total)}</em>
        </div>
        <div class="cat-tip-list">
          ${recs.map(r => {
            const name = r.note || r.sub || '未命名';
            const date = String(r.date || '').replace(/-/g, '/');
            const note = r.remark || '';
            return `
            <div class="cat-tip-row" title="${esc(name + ' · ' + date + ' · ' + fmtMoney(r.amount) + (note ? ' · ' + note : ''))}">
              <div class="cat-tip-line1">
                <span class="cat-tip-name">${esc(name)}</span>
                <span class="cat-tip-amt">${fmtMoney(r.amount)}</span>
              </div>
              <div class="cat-tip-line2">
                <span class="cat-tip-date">${esc(date)}</span>
                <span class="cat-tip-note">${esc(note || '—')}</span>
              </div>
            </div>`;
          }).join('')}
        </div>`;
      tip.style.visibility = 'hidden';
      tip.style.opacity = '0';
      // 先量尺寸再定位：优先贴在分类右侧，放不下翻到左侧，并夹在视口内
      const cr = chip.getBoundingClientRect();
      const tw = tip.offsetWidth, th = tip.offsetHeight;
      let left = cr.right + 12;
      if (left + tw > window.innerWidth - 12) left = cr.left - tw - 12;
      if (left < 12) left = Math.max(12, Math.min(window.innerWidth - tw - 12, cr.left));
      let top = cr.top + cr.height / 2 - th / 2;
      top = Math.max(12, Math.min(top, window.innerHeight - th - 12));
      tip.style.left = left + 'px';
      tip.style.top = top + 'px';
      tip.style.visibility = 'visible';
      tip.style.opacity = '1';
    };

    root.querySelectorAll('.cat-chip[data-si]').forEach(chip => {
      const g = groups[Number(chip.dataset.si)];
      if (!g) return;
      chip.addEventListener('mouseenter', () => { clearTimeout(timer); show(chip, g); });
      chip.addEventListener('mouseleave', () => { timer = setTimeout(hide, 180); });
      chip.addEventListener('focus', () => show(chip, g));
      chip.addEventListener('blur', hide);
      chip.addEventListener('click', () => show(chip, g));
    });

    // 页面滚动时收起，避免浮层和分类错位；浮层内部滚动（看更多账单）不收起
    if (this._catTipScrollOff) this._catTipScrollOff();
    const onScroll = e => { if (!tip.contains(e.target)) hide(); };
    window.addEventListener('scroll', onScroll, true);
    this._catTipScrollOff = () => window.removeEventListener('scroll', onScroll, true);
  },

  /* ---------- 视图：预算设置（大类月预算 → 年预算推算 + 关注小类 + 快乐基金） ---------- */
  renderBudget() {
    const el = document.getElementById('view-budget');
    const lid = this.state.currentLedgerId;
    const month = thisMonth();
    const year = String(new Date().getFullYear());
    const ledgerName = this.curLedger() ? this.curLedger().name : '';
    const cats = this.catsOf(lid).filter(c => c.kind !== 'income');
    if (!(this._budgetOpen instanceof Set)) this._budgetOpen = new Set(cats[0] ? [cats[0].name] : []);


    // 关注的小类：过滤掉已删除/非法项
    const followed = new Set();
    this.followKeys(lid).forEach(k => {
      const i = k.indexOf('::');
      if (i < 0) return;
      const cat = k.slice(0, i), sub = k.slice(i + 2);
      const c = this.catByName(lid, cat);
      if (c && sub && (c.subs || []).includes(sub)) followed.add(cat + '::' + sub);
    });
    const followedList = [];
    cats.forEach(c => (c.subs || []).forEach(s => {
      if (followed.has(c.name + '::' + s)) followedList.push({ cat: c.name, sub: s });
    }));

    const monthPlan = cats.reduce((s, c) => s + this.budgetCatMonthly(lid, c.name), 0);
    const monthUsed = this.recsOf(lid)
      .filter(r => monthOf(r.date) === month && (r.kind || this.kindOf(lid, r.category)) !== 'income')
      .reduce((s, r) => s + (Number(r.amount) || 0), 0);
    const yearUsed = this.yearSummary(lid, year).expense;
    const yearPlan = monthPlan * 12;
    const annualPct = yearPlan > 0 ? yearUsed / yearPlan : 0;
    const lvl = p => (p > 1 ? 'over' : p >= 0.8 ? 'warn' : '');

    const happyItems = this.happyItems(lid);
    const happyRows = happyItems.map(it => ({ it, st: this.happyStats(lid, it) }));
    const happyBalance = happyRows.reduce((s, x) => s + x.st.balance, 0);
    const happyMonthly = happyRows.reduce((s, x) => s + x.st.monthly, 0);
    const happyMonthSpent = happyRows.reduce((s, x) => s + x.st.thisMonthSpent, 0);
    const happyLow = happyRows.filter(x => x.st.monthly > 0 && x.st.balance <= x.st.monthly).length;

    el.innerHTML = this.pageHeadHTML('budget') + `
      <div class="card budget-summary">
        <div class="card-head">
          <div><div class="card-title">预算总览</div><div class="card-sub">${year} 年 · ${esc(ledgerName)} · 大类月预算自动推算年预算</div></div>
        </div>
        <div class="budget-metrics">
          <div class="bm"><span>本月预算合计</span><b>${fmtMoney(monthPlan)}</b></div>
          <div class="bm"><span>本月已用</span><b class="${monthPlan ? lvl(monthUsed / monthPlan) : ''}">${fmtMoney(monthUsed)}</b></div>
          <div class="bm"><span>年度预算（推算）</span><b>${fmtMoney(yearPlan)}</b></div>
          <div class="bm"><span>年度已用</span><b class="${yearPlan ? lvl(annualPct) : ''}">${fmtMoney(yearUsed)}</b></div>
        </div>
        <div class="bar"><div class="bar-fill ${yearPlan ? lvl(annualPct) : ''}" style="width:${yearPlan ? Math.min(100, annualPct * 100) : 0}%"></div></div>
        <div class="yb-hint ${yearPlan ? lvl(annualPct) : ''}">${yearPlan
          ? (annualPct > 1 ? '年度进度 · 已超支 ' + Math.round((annualPct - 1) * 100) + '%' : '年度进度 · 已用 ' + Math.round(annualPct * 100) + '%')
          : '给大类填写月预算后，这里会自动推算年度预算'}</div>
      </div>

      <div class="card happy-card">
        <div class="card-head happy-head">
          <div>
            <div class="happy-eyebrow">HAPPY FUND</div>
            <div class="happy-title">快乐基金</div>
            <div class="card-sub">没花完的月度预算自动滚存 · 共 ${happyItems.length} 项${happyLow ? ' · ' + happyLow + ' 项需留意' : ''}</div>
          </div>
          <button type="button" class="btn btn-sm btn-primary happy-add" data-happy-add>添加快乐项</button>
        </div>
        ${happyItems.length
          ? `<div class="happy-kpis">
              <div class="hk"><span>累计可花</span><b class="${happyBalance < 0 ? 'over' : ''}">${happyBalance < 0 ? '-' : ''}${fmtMoney(Math.abs(happyBalance))}</b></div>
              <div class="hk"><span>每月预算</span><b>${fmtMoney(happyMonthly)}</b></div>
              <div class="hk"><span>本月已花</span><b>${fmtMoney(happyMonthSpent)}</b></div>
              <div class="hk"><span>需留意</span><b class="${happyLow ? 'warn' : ''}">${happyLow} 项</b></div>
            </div>
            <div class="happy-grid">${happyRows.map((x, i) => this._happyTileHTML(lid, x.it, x.st, i)).join('')}</div>
            <div class="happy-tip">余额 = 每月预算 × 已过月数 − 关联类目的实际账单支出，全部自动推导，不需要手动存钱：某个月没花就整笔滚存，花了就只把剩下的滚存下来。</div>`
          : `<div class="happy-empty">
              <div class="he-art" aria-hidden="true"><span>🎁</span></div>
              <div class="he-title">给自己留一点不心疼的钱</div>
              <p>给旅游、买衣服这类「快乐消费」设一个月度预算，没花完的部分自动攒到下个月；账单里关联类目的支出会自动扣减，不会和日常预算互相内耗。</p>
              <button type="button" class="btn btn-primary" data-happy-add>添加第一个快乐项</button>
            </div>`}
      </div>

      <div class="card">
        <div class="card-head">
          <div><div class="card-title">感兴趣的类目</div><div class="card-sub">点击小类右上角的 ❤️ 加入这里，再点一次取消 · 共 ${followedList.length} 个</div></div>
        </div>
        ${followedList.length
          ? `<div class="interest-grid">${followedList.map(x => this._budgetSubTileHTML(lid, x.cat, x.sub, true, true)).join('')}</div>`
          : '<div class="interest-empty">还没有关注的类目。展开下方大类，点小类右上角的 ❤️ 就能固定到这里，方便每月快速查看和调整。</div>'}
      </div>

      <div class="card">
        <div class="card-head">
          <div><div class="card-title">大类预算</div><div class="card-sub">手动填写月预算，年预算 = 月预算 × 12 · 点击大类展开小类</div></div>
        </div>
        <div class="cat-list">
          ${cats.map(c => this._budgetCatRowHTML(lid, c, followed)).join('') || '<div class="empty"><p>当前账本暂无支出类目</p></div>'}
        </div>
      </div>

      <div class="card">
        <div class="card-title" style="margin-bottom:10px">颜色规则</div>
        <div style="display:flex;gap:18px;flex-wrap:wrap;font-size:12.5px;color:var(--muted)">
          <span><span class="legend-dot" style="display:inline-block;width:10px;height:10px;border-radius:3px;background:#7C8C72;margin-right:6px"></span>80% 以下 · 正常</span>
          <span><span class="legend-dot" style="display:inline-block;width:10px;height:10px;border-radius:3px;background:#B0763C;margin-right:6px"></span>80%–100% · 橙色预警</span>
          <span><span class="legend-dot" style="display:inline-block;width:10px;height:10px;border-radius:3px;background:#C05B4A;margin-right:6px"></span>超过 100% · 红色超支</span>
        </div>
      </div>`;

    el.querySelectorAll('.budget-cat-row').forEach(row => {
      const toggle = () => {
        const cat = row.dataset.bcat;
        if (this._budgetOpen.has(cat)) this._budgetOpen.delete(cat);
        else this._budgetOpen.add(cat);
        this.renderBudget();
      };
      row.onclick = e => { if (e.target.closest('input,button,label')) return; toggle(); };
      row.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } };
    });
    el.querySelectorAll('.budget-in').forEach(inp => {
      inp.onclick = e => e.stopPropagation();
      inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } };
      inp.onchange = () => this.saveBudgetCell(inp);
    });
    el.querySelectorAll('[data-heart-cat]').forEach(b => {
      b.onclick = e => { e.stopPropagation(); this.toggleBudgetFollow(b.dataset.heartCat, b.dataset.heartSub); };
    });
    el.querySelectorAll('[data-happy-add]').forEach(b => { b.onclick = () => this.openHappyEditor(); });
    el.querySelectorAll('[data-happy-edit]').forEach(b => { b.onclick = () => this.openHappyEditor(b.dataset.hid); });
  },

  /* 单个快乐基金项：滚存余额 + 月度刻度 */
  _happyTileHTML(lid, it, st, idx) {
    const target = Number(it.target) || 0;
    const monthly = st.monthly;
    const balance = st.balance;
    const tone = monthly <= 0 ? '' : balance < 0 ? 'over' : balance <= monthly ? 'warn' : '';
    const balText = balance < 0 ? '-' + fmtMoney(-balance) : fmtMoney(balance);
    const pill = monthly <= 0
      ? '未设预算'
      : balance < 0
        ? '已超支'
        : balance < monthly
          ? '不足一月'
          : balance === monthly
            ? '只够一月'
            : '还能花 ' + Math.floor(balance / monthly) + ' 个月';
    // 月度刻度：每个小格 = 一段时间预算，已花部分按比例填色，直观看到「花了几个月的量」
    const segCount = Math.max(1, Math.min(st.months, 12));
    const usedPerSeg = monthly > 0 ? (st.spent / monthly) / (st.months / segCount) : 0;
    const segs = Array.from({ length: segCount }, (_, i) => {
      const f = Math.max(0, Math.min(1, usedPerSeg - i));
      return `<i><span style="width:${Math.round(f * 100)}%"></span></i>`;
    }).join('');
    const goalText = target > 0
      ? (balance >= target ? '已攒够 ' + fmtMoney(target, { plain: true }) + '，可以出手' : '目标 ' + fmtMoney(target, { plain: true }) + ' · 还差 ' + fmtMoney(target - balance, { plain: true }))
      : '';
    return `<article class="happy-tile ${tone}" data-hid="${esc(it.id)}" style="animation-delay:${Math.min(idx, 8) * 45}ms">
      <div class="ht-head">
        <span class="ht-emoji">${esc(it.emoji || '🎁')}</span>
        <span class="ht-titles">
          <b class="ht-name">${esc(it.name)}</b>
          <span class="ht-subline">${monthly > 0 ? '每月 ' + fmtMoney(monthly, { plain: true }) : '未设月预算'}${target > 0 ? ' · 目标 ' + fmtMoney(target, { plain: true }) : ''}</span>
        </span>
        <button type="button" class="ht-edit" data-happy-edit data-hid="${esc(it.id)}" title="设置 / 删除" aria-label="设置 ${esc(it.name)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
        </button>
      </div>
      <div class="ht-balance">
        <div class="ht-nums"><span class="ht-label">还可花</span><b class="${tone}">${balText}</b></div>
        <span class="ht-pill ${tone}">${pill}</span>
      </div>
      <div class="ht-meter" title="累计预算已用 ${st.total > 0 ? Math.round(st.spent / st.total * 100) : 0}%">${segs}</div>
      <div class="ht-meta">
        <span class="${st.thisMonthSpent > monthly ? 'hot' : ''}">本月已花 ${fmtMoney(st.thisMonthSpent, { plain: true })}</span>
        <span>已攒 ${st.months} 个月</span>
      </div>
      <div class="ht-foot">
        <span>累计预算 ${fmtMoney(st.total, { plain: true })}</span>
        <span class="ht-sep">·</span>
        <span>已花 ${fmtMoney(st.spent, { plain: true })}</span>
      </div>
      ${goalText ? `<div class="ht-goal ${balance >= target ? 'ok' : ''}">${goalText}</div>` : ''}
    </article>`;
  },

  /* 新建 / 编辑快乐项：每月预算 + 关联类目集合 + 起始月 */
  openHappyEditor(id) {
    const lid = this.state.currentLedgerId;
    if (!lid) return;
    const items = this.happyItems(lid);
    const it = id ? items.find(x => x.id === id) : null;
    const cats = this.catsOf(lid).filter(c => c.kind !== 'income');
    if (!cats.length) { this.toast('当前账本暂无支出类目', ''); return; }
    const cur = thisMonth();
    const keys = it ? it.keys : [];
    const startMonth = it ? it.startMonth : cur;
    const groupHTML = cats.map(c => {
      const whole = keys.indexOf(c.name + '::') >= 0;
      const subs = c.subs || [];
      const onCount = subs.filter(s => whole || keys.indexOf(c.name + '::' + s) >= 0).length;
      return `<div class="fp-group hy-cat-group" data-cat="${esc(c.name)}">
        <label class="fp-cat"><input type="checkbox" data-gcat ${whole ? 'checked' : ''}><b>${catEmoji(c.name)} ${esc(c.name)}</b><span class="fp-kind">整个大类</span><span class="fp-count" data-gcount>${onCount}/${subs.length}</span></label>
        <div class="fp-subs">${subs.map(s => {
          const k = c.name + '::' + s;
          const on = whole || keys.indexOf(k) >= 0;
          return `<label class="fp-sub"><input type="checkbox" data-key="${esc(k)}" ${on ? 'checked' : ''} ${whole ? 'disabled' : ''}>${esc(s)}</label>`;
        }).join('') || '<span class="fp-none">暂无小类</span>'}</div>
      </div>`;
    }).join('');
    const emoji0 = it ? (it.emoji || '🎁') : '🎁';

    const m = this.openModal(`
      <div class="hy-modal-head">
        <div class="hy-eyebrow">HAPPY FUND</div>
        <div class="modal-title hy-modal-title">${it ? '设置快乐项' : '新建快乐项'}<button class="icon-btn" style="display:flex" data-close>✕</button></div>
      </div>
      <p class="fp-tip">每月预算自动滚存：这个月没花完的留到下个月，账单里关联类目的支出会自动扣减。</p>
      <div class="happy-form">
        <div class="hy-grid2">
          <div class="field"><label>名称</label><input id="hy-name" type="text" maxlength="16" value="${esc(it ? it.name : '')}" placeholder="如：旅游、买衣服"></div>
          <div class="field"><label>图标</label><input id="hy-emoji" type="text" maxlength="4" value="${esc(emoji0)}">
            <div class="hy-emojis">${HAPPY_EMOJIS.map(e => `<button type="button" class="hy-emoji${e === emoji0 ? ' on' : ''}" data-e="${e}" aria-label="图标 ${e}">${e}</button>`).join('')}</div>
          </div>
        </div>
        <div class="hy-grid2">
          <div class="field"><label>每月预算</label><div class="hy-money"><span>¥</span><input id="hy-monthly" type="number" min="0" step="0.01" value="${it ? (Number(it.monthly) || '') : ''}" placeholder="0.00"></div></div>
          <div class="field"><label>起始月</label><input id="hy-start" type="text" class="cal-input" readonly value="${esc(startMonth)}" data-month="${esc(startMonth)}" data-cal-mode="month" placeholder="选择月份"></div>
        </div>
        <div class="hy-preview" id="hy-preview"></div>
        <div class="field"><label>目标金额（可选）</label><div class="hy-money"><span>¥</span><input id="hy-target" type="number" min="0" step="0.01" value="${it ? (Number(it.target) || '') : ''}" placeholder="攒够多少就想出手"></div></div>
        <div class="field"><label>关联类目（这些类目的账单支出会自动扣减）</label>
          <div class="fp-wrap hy-cats">${groupHTML}</div>
          <div class="hy-cat-tip">勾大类 = 该大类下所有小类；旅游这种跨多个类目的消费，可以同时勾多个小类。同类目只放一个快乐项，避免重复扣减。</div>
        </div>
      </div>
      <div class="modal-acts">
        ${it ? '<button class="btn btn-ghost" id="hy-del" style="margin-right:auto;color:var(--danger)">删除</button>' : ''}
        <button class="btn btn-ghost" data-close>取消</button>
        <button class="btn btn-primary" id="hy-save">保存</button>
      </div>
    `, true, 'happy-modal', 'form-mask');

    const emojiInp = m.querySelector('#hy-emoji');
    m.querySelectorAll('.hy-emoji').forEach(b => {
      b.onclick = () => {
        emojiInp.value = b.dataset.e;
        m.querySelectorAll('.hy-emoji').forEach(x => x.classList.toggle('on', x === b));
      };
    });

    m.querySelectorAll('.hy-cat-group').forEach(g => {
      const gb = g.querySelector('[data-gcat]');
      const boxes = [...g.querySelectorAll('.fp-sub input')];
      const cnt = g.querySelector('[data-gcount]');
      const syncCount = () => { if (cnt) cnt.textContent = boxes.filter(b => b.checked).length + '/' + boxes.length; };
      const on = boxes.filter(b => b.checked).length;
      if (!gb.checked && on > 0) gb.indeterminate = true;
      gb.onchange = () => {
        boxes.forEach(b => { b.checked = gb.checked; b.disabled = gb.checked; });
        gb.indeterminate = false;
        syncCount();
      };
      boxes.forEach(b => { b.onchange = syncCount; });
    });

    // 起始月：站内月份选择器（不是浏览器原生 month 控件）
    const startInp = m.querySelector('#hy-start');
    startInp.onclick = () => this.openCalendar(startInp, 'month');

    // 实时预览：到本月能攒下多少
    const monthlyInp = m.querySelector('#hy-monthly');
    const preview = m.querySelector('#hy-preview');
    const renderPreview = () => {
      let start = startInp.value;
      if (!/^\d{4}-\d{2}$/.test(start) || start > cur) start = cur;
      const [sy, sm] = start.split('-').map(Number);
      const [cy, cm] = cur.split('-').map(Number);
      const months = Math.max(1, (cy - sy) * 12 + (cm - sm) + 1);
      const monthly = parseFloat(monthlyInp.value) || 0;
      preview.innerHTML = monthly > 0
        ? `<span class="hp-k">${start} 起</span><b>${months}</b> 个月 · 到本月累计预算 <b>${fmtMoney(monthly * months)}</b>`
        : '<span class="hp-k">填写每月预算</span>这里会显示到本月能攒下多少';
    };
    startInp.addEventListener('change', renderPreview);
    monthlyInp.addEventListener('input', renderPreview);
    renderPreview();

    m.querySelector('#hy-save').onclick = async () => {
      const name = m.querySelector('#hy-name').value.trim();
      if (!name) { this.toast('请填写名称', 'err'); m.querySelector('#hy-name').focus(); return; }
      const num = sel => Math.max(0, Math.round((parseFloat(m.querySelector(sel).value) || 0) * 100) / 100);
      const monthly = num('#hy-monthly');
      if (monthly <= 0) { this.toast('请填写每月预算', 'err'); m.querySelector('#hy-monthly').focus(); return; }
      let start = startInp.value;
      if (!/^\d{4}-\d{2}$/.test(start) || start > cur) start = cur;
      const picked = [];
      m.querySelectorAll('.hy-cat-group').forEach(g => {
        const cat = g.dataset.cat;
        if (g.querySelector('[data-gcat]').checked) picked.push(cat + '::');
        else g.querySelectorAll('.fp-sub input').forEach(b => { if (b.checked) picked.push(b.dataset.key); });
      });
      if (!picked.length) { this.toast('请至少勾选一个关联类目', 'err'); return; }
      const next = items.slice();
      const item = {
        id: it ? it.id : uid(),
        name, emoji: emojiInp.value.trim() || '🎁',
        monthly, startMonth: start,
        target: num('#hy-target'),
        keys: picked
      };
      if (it) next[next.findIndex(x => x.id === it.id)] = item;
      else next.push(item);
      try {
        await this.saveHappyItems(lid, next);
        this.closeModal();
        await this.loadData();
        this.toast(it ? '快乐项已更新' : '已添加，预算从 ' + start + ' 开始滚存', 'ok');
      } catch (e) { this.toast(e.message || '保存失败', 'err'); }
    };

    const del = m.querySelector('#hy-del');
    if (del) del.onclick = async () => {
      try {
        await this.saveHappyItems(lid, items.filter(x => x.id !== it.id));
        this.closeModal();
        await this.loadData();
        this.toast('已删除「' + it.name + '」', 'ok');
      } catch (e) { this.toast(e.message || '删除失败', 'err'); }
    };
  },

  /* 单个大类预算行（样式复用统计页大类排行） */
  _budgetCatRowHTML(lid, c, followed) {
    const month = thisMonth();
    const own = this.budgetOf(lid, c.name, '');
    const ownV = own ? Number(own.amount) || 0 : 0;
    const monthly = this.budgetCatMonthly(lid, c.name);
    const used = this.catMonthUsed(lid, c.name, month);
    const pct = monthly > 0 ? used / monthly : 0;
    const tone = pct > 1 ? 'over' : pct >= 0.8 ? 'warn' : '';
    const open = this._budgetOpen.has(c.name);
    return `<div class="cat-item budget-item${open ? ' open' : ''}">
      <div class="cat-row budget-cat-row" data-bcat="${esc(c.name)}" role="button" tabindex="0" aria-expanded="${open}">
        <span class="cat-emoji">${catEmoji(c.name)}</span>
        <span class="cat-main">
          <span class="cat-name-line"><b>${esc(c.name)}</b><span class="cat-share ${tone}">${monthly > 0 ? Math.round(pct * 100) + '%' : '未设预算'}</span></span>
          <span class="cat-bar"><i class="${tone}" style="width:${monthly > 0 ? Math.min(100, pct * 100) : 0}%"></i></span>
        </span>
        <span class="budget-right">
          <b class="budget-year">年 ${monthly > 0 ? fmtMoney(monthly * 12, { plain: true }) : '—'}</b>
          <label class="budget-month">月 <input class="budget-in" type="number" min="0" step="0.01" value="${ownV || ''}" placeholder="${ownV ? '未设置' : (monthly > 0 ? '小类 ' + fmtShort(monthly) : '未设置')}" title="${ownV ? '大类月预算' : (monthly > 0 ? '未设置大类预算，当前按小类预算合计 ' + fmtMoney(monthly, { plain: true }) : '未设置')}" data-bcat="${esc(c.name)}" data-bsub=""></label>
        </span>
        <svg class="cat-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
      </div>
      <div class="cat-subs budget-subs" ${open ? '' : 'hidden'}>
        ${(c.subs || []).map(s => this._budgetSubTileHTML(lid, c.name, s, followed.has(c.name + '::' + s), false)).join('') || '<div class="cat-empty">该大类下暂无小类</div>'}
      </div>
    </div>`;
  },

  /* 小类预算方块：月预算 → 年预算，右上角红心关注 */
  _budgetSubTileHTML(lid, cat, sub, followed, showCat) {
    const month = thisMonth();
    const b = this.budgetOf(lid, cat, sub);
    const monthly = b ? Number(b.amount) || 0 : 0;
    const used = this.monthUsed(lid, cat, sub, month);
    return `<div class="budget-sub-tile${followed ? ' followed' : ''}">
      <div class="bst-head">
        <span class="bst-name">${showCat ? catEmoji(cat) + ' ' + esc(cat) + ' · ' + esc(sub) : (subEmoji(sub) || catEmoji(cat)) + ' ' + esc(sub)}</span>
        <button type="button" class="bst-heart${followed ? ' on' : ''}" data-heart-cat="${esc(cat)}" data-heart-sub="${esc(sub)}" title="${followed ? '取消关注' : '加入感兴趣的类目'}">♥</button>
      </div>
      <div class="bst-row"><label>月预算</label><input class="budget-in bst-in" type="number" min="0" step="0.01" value="${monthly || ''}" placeholder="未设置" data-bcat="${esc(cat)}" data-bsub="${esc(sub)}"></div>
      <div class="bst-meta"><span>年 ${monthly ? fmtMoney(monthly * 12, { plain: true }) : '—'}</span><span class="${monthly && used > monthly ? 'over' : ''}">本月已用 ${fmtMoney(used, { plain: true })}</span></div>
    </div>`;
  },

  async saveBudgetCell(inp) {
    const lid = this.state.currentLedgerId;
    if (!lid) return;
    const cat = inp.dataset.bcat;
    const sub = inp.dataset.bsub || '';
    const v = Math.max(0, Math.round((parseFloat(inp.value) || 0) * 100) / 100);
    const row = this.budgetOf(lid, cat, sub);
    try {
      if (row) {
        await Store.update('budgets', row.id, { amount: v });
        row.amount = v;
      } else if (v > 0) {
        const created = await Store.insert('budgets', { ledger_id: lid, category: cat, sub, amount: v, month: '', note: '' });
        if (created) this.state.budgets.push(created);
      }
      await this.syncAnnualBudget(lid);
      await this.loadData();
      this.toast((sub || cat) + ' 预算已更新', 'ok');
    } catch (e) { this.toast(e.message || '预算保存失败', 'err'); }
  },

  /* 年预算由大类月预算自动推算，并同步到 __annual__ 行，供首页/统计复用 */
  async syncAnnualBudget(lid) {
    const year = String(new Date().getFullYear());
    const total = Math.round(this.budgetMonthlyPlan(lid) * 12 * 100) / 100;
    const row = this.annualRow(lid, year);
    if (row) {
      if ((Number(row.amount) || 0) !== total) await Store.update('budgets', row.id, { amount: total });
    } else if (total > 0) {
      await Store.insert('budgets', { ledger_id: lid, category: BUDGET_ANNUAL, sub: year, amount: total, month: '', note: '' });
    }
  },

  async toggleBudgetFollow(cat, sub) {
    const lid = this.state.currentLedgerId;
    if (!lid) return;
    const key = cat + '::' + sub;
    const keys = this.followKeys(lid);
    const has = keys.includes(key);
    const next = has ? keys.filter(k => k !== key) : [...keys, key];
    try {
      await this.saveFollowKeys(next);
      await this.loadData();
      this.toast(has ? '已取消关注' : '已加入感兴趣的类目', 'ok');
    } catch (e) { this.toast(e.message || '关注设置保存失败', 'err'); }
  },

  /* 关注类目选择器（分类树，勾选后进入月度规划） */
  openFollowPicker() {
    const lid = this.state.currentLedgerId;
    const cats = this.catsOf(lid);
    const chosen = new Set(this.followKeys(lid));
    if (!cats.length) { this.toast('该账本暂无分类', ''); return; }

    const body = cats.map(c => {
      const subs = c.subs || [];
      const n = subs.filter(s => chosen.has(c.name + '::' + s)).length;
      return `<div class="fp-group" data-cat="${esc(c.name)}">
        <label class="fp-cat"><input type="checkbox" data-gcat ${n && n === subs.length ? 'checked' : ''}> <b>${esc(c.name)}</b><span class="fp-kind">${c.kind === 'income' ? '收入' : '支出'}</span><span class="fp-count" data-gcount>${n}/${subs.length}</span></label>
        <div class="fp-subs">${subs.map(s => `<label class="fp-sub"><input type="checkbox" data-k="${esc(c.name + '::' + s)}" ${chosen.has(c.name + '::' + s) ? 'checked' : ''}>${esc(s)}</label>`).join('') || '<span class="fp-none">暂无小类</span>'}</div>
      </div>`;
    }).join('');

    const m = this.openModal(`
      <div class="modal-title">选择关注类目<button class="icon-btn" style="display:flex" data-close>✕</button></div>
      <p class="fp-tip">勾选后才会出现在月度预算列表；未勾选的类目照常记账，并计入年度已用。</p>
      <div class="fp-wrap">${body}</div>
      <div class="modal-acts">
        <button class="btn btn-ghost" id="fp-none">全不选</button>
        <button class="btn btn-ghost" data-close>取消</button>
        <button class="btn btn-primary" id="fp-save">确定</button>
      </div>
    `, false, 'follow-modal');

    const syncGroup = g => {
      const boxes = [...g.querySelectorAll('.fp-sub input')];
      const on = boxes.filter(b => b.checked).length;
      const gb = g.querySelector('[data-gcat]');
      gb.checked = on > 0 && on === boxes.length;
      gb.indeterminate = on > 0 && on < boxes.length;
      const cnt = g.querySelector('[data-gcount]');
      if (cnt) cnt.textContent = on + '/' + boxes.length;
    };

    m.querySelectorAll('.fp-group').forEach(g => {
      syncGroup(g);
      g.querySelector('[data-gcat]').onchange = e => {
        g.querySelectorAll('.fp-sub input').forEach(b => { b.checked = e.target.checked; });
        syncGroup(g);
      };
      g.querySelectorAll('.fp-sub input').forEach(b => { b.onchange = () => syncGroup(g); });
    });

    m.querySelector('#fp-none').onclick = () => {
      m.querySelectorAll('.fp-sub input').forEach(b => { b.checked = false; });
      m.querySelectorAll('.fp-group').forEach(syncGroup);
    };

    m.querySelector('#fp-save').onclick = async () => {
      const keys = [...m.querySelectorAll('.fp-sub input')].filter(b => b.checked).map(b => b.dataset.k);
      try {
        await this.saveFollowKeys(keys);
        this.closeModal();
        await this.loadData();
        this.toast(keys.length ? '已关注 ' + keys.length + ' 个类目' : '已清空关注类目', 'ok');
      } catch (e) { this.toast(e.message, 'err'); }
    };
  },

  /* ---------- 视图：设置 ---------- */
  renderSettings() {
    const el = document.getElementById('view-settings');
    const mode = Store.mode;
    el.innerHTML = this.pageHeadHTML('settings') + `
      <div class="grid grid-2" style="margin-bottom:20px">
        <div class="stat-card">
          <div class="stat-label">当前账号</div>
          <div class="stat-value" style="font-size:18px">${esc(Store.user ? Store.user.email : '')}</div>
          <div class="stat-foot">${mode === 'supabase' ? '云端模式 · 数据实时同步' : '本地模式 · 数据仅存本浏览器'}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">数据概览</div>
          <div class="stat-value" style="font-size:18px">${this.state.records.length} 笔记录</div>
          <div class="stat-foot">${this.state.ledgers.length} 个账本 · ${this.state.categories.length} 个大类 · ${this.state.budgets.length} 项预算</div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div><div class="card-title">云端同步（Supabase）</div><div class="card-sub">填入你的项目 URL 与 anon key 后即可云端同步</div></div>
          <span class="badge ${mode === 'supabase' ? 'badge-green' : 'badge-gray'}">${mode === 'supabase' ? '已连接' : '未连接'}</span>
        </div>
        <div class="grid grid-2">
          <div class="field"><label>Project URL</label><input id="cfg-url" type="text" value="${esc(Store.cfg.url)}" placeholder="https://xxxx.supabase.co"></div>
          <div class="field"><label>anon / publishable key</label><input id="cfg-key" type="text" value="${esc(Store.cfg.key)}" placeholder="sb_publishable_..."></div>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px">
          <button class="btn btn-primary" id="cfg-save">保存并连接</button>
          <button class="btn btn-ghost" id="cfg-test">测试连接</button>
          <button class="btn btn-ghost" id="cfg-local">切回本地模式</button>
        </div>
        <details style="margin-top:16px">
          <summary style="cursor:pointer;font-size:13px;font-weight:700;color:var(--purple)">首次使用？点此执行建表 SQL（含行级安全 RLS）</summary>
          <p style="font-size:12.5px;color:var(--muted);margin:10px 0">共 2 步（你的项目一次只接受单条 SQL）：<br>
            <b>第 1 步</b>：复制下面整段 → Supabase SQL Editor → 粘贴并 Run（无输出即成功）<br>
            <b>第 2 步</b>：点「复制执行命令」→ 新建查询 → 粘贴并 Run，看到 done 即成功</p>
          <div style="position:relative">
            <pre id="sql-block" style="background:#0F1730;color:#D6E0F5;border-radius:12px;padding:16px;font-size:11.5px;line-height:1.6;overflow:auto;max-height:320px">${esc(SQL_SCHEMA)}</pre>
            <button class="btn btn-sm btn-accent" id="sql-copy" style="position:absolute;top:10px;right:10px">复制 SQL</button>
          </div>
          <div style="display:flex;gap:10px;align-items:center;margin-top:10px;flex-wrap:wrap">
            <button class="btn btn-sm btn-purple" id="sql-copy-run">复制执行命令（第 2 步）</button>
            <code style="font-size:12px;color:var(--muted)">select public.setup_finance_tables();</code>
          </div>
          <div style="display:flex;gap:10px;align-items:center;margin-top:10px;flex-wrap:wrap">
            <button class="btn btn-sm btn-ghost" id="sql-list-cols">复制清单分组补列 SQL</button>
            <span style="font-size:12px;color:${this._listSchemaOk === false ? 'var(--danger)' : 'var(--muted)'}">
              ${this._listSchemaOk === false ? '数据库缺少 list_id / list_title，清单暂时无法分组保存' : '清单分组列已就绪'}
            </span>
          </div>
        </details>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;padding-top:16px;border-top:1px dashed var(--line)">
          <button class="btn btn-ghost" id="data-export">导出数据（JSON）</button>
          <button class="btn btn-ghost" id="data-import">导入数据</button>
          <button class="btn btn-ghost" id="data-dedup">数据去重</button>
          <input type="file" id="import-file" accept=".json" hidden>
          ${mode === 'supabase' ? '<button class="btn btn-purple" id="data-migrate">迁移本地数据到云端</button>' : ''}
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div><div class="card-title">分类管理</div><div class="card-sub">增删改查大类与小类</div></div>
          <select id="cfg-ledger" style="height:36px;border:1px solid var(--line);border-radius:10px;padding:0 10px;background:#fff">
            ${this.state.ledgers.map(l => '<option value="' + l.id + '" ' + (l.type === this.state.settingsLedgerType ? 'selected' : '') + '>' + esc(l.name) + '</option>').join('')}
          </select>
        </div>
        <div id="cat-mgr"></div>
        <div style="display:flex;gap:10px;margin-top:16px;flex-wrap:wrap">
          <input id="new-cat-name" placeholder="新大类名称" style="flex:1;min-width:140px;height:38px;border:1px solid var(--line);border-radius:10px;padding:0 12px;background:#fff">
          <select id="new-cat-kind" style="height:38px;border:1px solid var(--line);border-radius:10px;padding:0 10px;background:#fff">
            <option value="expense">支出</option><option value="income">收入</option>
          </select>
          <button class="btn btn-primary" id="add-cat">添加大类</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><div><div class="card-title">快捷模板</div><div class="card-sub">首页快捷按钮</div></div></div>
        <div id="tpl-mgr"></div>
        <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap">
          <select id="tpl-cat" style="flex:1;min-width:130px;height:38px;border:1px solid var(--line);border-radius:10px;padding:0 10px;background:#fff"></select>
          <select id="tpl-sub" style="flex:1;min-width:130px;height:38px;border:1px solid var(--line);border-radius:10px;padding:0 10px;background:#fff"></select>
          <button type="button" class="icon-trigger icon-trigger-sm" id="tpl-icon-pick" title="为这个快捷模板选择图标">
            <span class="icon-trigger-ico" id="tpl-icon-preview"></span>
            <span class="icon-trigger-txt" id="tpl-icon-pick-txt">自动图标</span>
            <span class="icon-trigger-arrow">›</span>
          </button>
          <button class="btn btn-primary" id="add-tpl">添加模板</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><div><div class="card-title">季节自动切换</div><div class="card-sub">衣裤鞋袜类好物按季节自动切换使用状态</div></div>
          <span class="badge badge-green" id="season-now">当前：夏季</span>
        </div>
        <p class="season-note">系统按当前月份判断季节，自动把「衣裤鞋袜」类、且打了对应季节标签（夏季 / 冬季 / 春秋季）的好物设为<b class="u-using">使用中</b>，其余季节的设为<b class="u-idle">闲置中</b>。仅在「使用中 ↔ 闲置中」之间切换；<b class="u-unused">未使用</b> 与 <b class="u-dropped">已弃用</b>/<b class="u-depleted">已磬用</b> 不受影响。手动改过状态的单件好物，自动切换不再动它。</p>
        <div class="season-grid" id="season-grid"></div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px">
          <button class="btn btn-primary" id="season-save">保存季节配置</button>
          <button class="btn btn-ghost" id="season-apply">立即应用切换</button>
        </div>
      </div>
`;

    /* --- 云端配置 --- */
    el.querySelector('#cfg-save').onclick = async () => {
      const url = el.querySelector('#cfg-url').value.trim();
      const key = el.querySelector('#cfg-key').value.trim();
      if (!url || !key) return this.toast('请填写完整的 URL 和 key', 'err');
      const mode2 = Store.saveCfg({ url, key });
      if (mode2 === 'supabase') { this.toast('已连接 Supabase', 'ok'); location.reload(); }
      else this.toast('配置已保存，但 Supabase SDK 未加载（检查网络）', 'err');
    };
    el.querySelector('#cfg-test').onclick = async () => {
      const url = el.querySelector('#cfg-url').value.trim();
      const key = el.querySelector('#cfg-key').value.trim();
      if (url !== Store.cfg.url || key !== Store.cfg.key) Store.saveCfg({ url, key });
      const r = await Store.testConnection();
      this.toast(r.msg, r.ok ? 'ok' : 'err');
      this.renderChrome();
    };
    el.querySelector('#cfg-local').onclick = async () => {
      const ok = await this.confirmDialog('切回本地模式', '将断开 Supabase，数据只保存在本浏览器。确定吗？');
      if (!ok) return;
      Store.clearCfg();
      location.reload();
    };
    el.querySelector('#sql-copy').onclick = async () => {
      try { await navigator.clipboard.writeText(SQL_SCHEMA); this.toast('第 1 步 SQL 已复制，粘贴并 Run 后再执行第 2 步', 'ok'); }
      catch (e) { this.toast('复制失败，请手动选择复制', 'err'); }
    };
    el.querySelector('#sql-copy-run').onclick = async () => {
      try { await navigator.clipboard.writeText('select public.setup_finance_tables();'); this.toast('执行命令已复制，粘贴并 Run 即可', 'ok'); }
      catch (e) { this.toast('复制失败，请手动选择复制', 'err'); }
    };
    const listColsBtn = el.querySelector('#sql-list-cols');
    if (listColsBtn) listColsBtn.onclick = async () => {
      const sql = "alter table records add column if not exists list_id text not null default '';\n"
        + "alter table records add column if not exists list_title text not null default '';";
      try { await navigator.clipboard.writeText(sql); this.toast('已复制，去 Supabase SQL Editor 粘贴并 Run，然后刷新页面', 'ok'); }
      catch (e) { this.toast('复制失败，请手动选择复制', 'err'); }
    };
    el.querySelector('#data-export').onclick = async () => {
      try { const d = await Store.exportAll(); downloadJSON(d, '财务管家数据备份-' + todayStr() + '.json'); this.toast('已导出', 'ok'); }
      catch (e) { this.toast(e.message, 'err'); }
    };
    const fileInp = el.querySelector('#import-file');
    el.querySelector('#data-import').onclick = () => fileInp.click();
    fileInp.onchange = async () => {
      try {
        const data = await readJSONFile(fileInp);
        const kind = (typeof NotionImport !== 'undefined' && NotionImport.detect(data)) || null;
        if (kind === 'notion') {
          // Notion 账本导出：去重 + 补齐分类 + 分批写入（与导入页同一套逻辑）
          const plan = await NotionImport.plan(data);
          const ok = await this.confirmDialog('导入 Notion 数据',
            '将与云端现有记录比对去重：预计新增 ' + plan.toInsert.length + ' 条' +
            (plan.dupCount ? '（跳过重复 ' + plan.dupCount + ' 条）' : '') +
            (plan.catPlan.length ? '，补齐 ' + plan.catPlan.length + ' 个分类的小类' : '') + '。确定导入吗？');
          if (!ok) return;
          const ov = document.createElement('div');
          ov.style.cssText = 'position:fixed;inset:0;background:rgba(64,60,52,.45);display:flex;align-items:center;justify-content:center;z-index:200';
          ov.innerHTML = '<div style="background:#fff;border-radius:14px;padding:22px 26px;min-width:250px;text-align:center;box-shadow:0 12px 40px rgba(64,60,52,.18)">' +
            '<div style="font-weight:800;margin-bottom:8px">正在导入 Notion 数据</div>' +
            '<div class="imp-pct" style="font-size:13px;color:var(--muted)">准备中…</div>' +
            '<div style="font-size:11.5px;color:#B0763C;margin-top:10px">导入期间请勿关闭或刷新页面</div></div>';
          document.getElementById('modal-root').appendChild(ov);
          this.syncModalLock();
          const pct = ov.querySelector('.imp-pct');
          try {
            const r = await NotionImport.run(data, plan, (done, total) => { pct.textContent = done + ' / ' + total; });
            this.toast('导入完成：新增 ' + r.added + ' 条' + (r.failed ? '，失败 ' + r.failed + ' 条' : ''), r.failed ? 'err' : 'ok');
          } finally { ov.remove(); this.syncModalLock(); }
          await this.loadData();
          return;
        }
        if (kind === 'backup') {
          const ok = await this.confirmDialog('导入数据', '导入将追加数据到当前模式（可能产生重复记录），确定继续吗？');
          if (!ok) return;
          await Store.importAll(data, false);
          this.toast('导入完成', 'ok');
          await this.loadData();
          return;
        }
        this.toast('文件格式无法识别（支持 Notion 导出 JSON 或本 App 的数据备份）', 'err');
      } catch (e) { this.toast(e.message, 'err'); }
      fileInp.value = '';
    };
    const mig = el.querySelector('#data-migrate');
    if (mig) mig.onclick = async () => {
      const email = Store.user ? Store.user.email : '';
      const local = JSON.parse(localStorage.getItem('fin_db_' + email) || 'null');
      if (!local) return this.toast('没有找到本地数据', 'err');
      const ok = await this.confirmDialog('迁移到云端', '将把本浏览器的本地数据（已存在云端的记录会跳过）迁移到 Supabase，确定吗？');
      if (!ok) return;
      try {
        const exist = await Promise.all(['ledgers', 'categories', 'records', 'budgets', 'templates'].map(t => Store.list(t)));
        const existIds = new Set(exist.flat().map(r => r.id));
        let n = 0;
        for (const table of ['ledgers', 'categories', 'records', 'budgets', 'templates']) {
          for (const r of (local[table] || [])) {
            if (existIds.has(r.id)) continue;
            const row = { ...r }; delete row.user_id; delete row.created_at;
            try { await Store.insert(table, row); n++; } catch (e2) { console.warn(e2); }
          }
        }
        this.toast('已迁移 ' + n + ' 条数据', 'ok');
        await this.loadData();
      } catch (e) { this.toast(e.message, 'err'); }
    };

    /* --- 数据去重：同账本下 日期+类型+大类+小类+金额+备注 全同视为重复，
           每组保留一条（优先有收藏/评分的，其次最早写入的），其余批量删除 --- */
    const dedupBtn = el.querySelector('#data-dedup');
    if (dedupBtn) dedupBtn.onclick = async () => {
      try {
        const recs = this.state.records || [];
        const key = r => [r.ledger_id || '', r.date, r.kind || 'expense', r.category, r.sub || '', Number(r.amount).toFixed(2), r.note || ''].join('|');
        const groups = new Map();
        for (const r of recs) {
          const k = key(r);
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k).push(r);
        }
        let dupGroups = 0;
        const toDelete = [];
        for (const [, g] of groups) {
          if (g.length < 2) continue;
          dupGroups++;
          g.sort((a, b) => {
            const fa = (a.favorite ? 2 : 0) + ((a.rating || 0) !== 0 ? 1 : 0);
            const fb = (b.favorite ? 2 : 0) + ((b.rating || 0) !== 0 ? 1 : 0);
            if (fa !== fb) return fb - fa;
            return String(a.created_at || '').localeCompare(String(b.created_at || ''));
          });
          for (let i = 1; i < g.length; i++) toDelete.push(g[i].id);
        }
        if (!toDelete.length) { this.toast('没有重复记录'); return; }
        const ok = await this.confirmDialog('数据去重',
          '发现 ' + dupGroups + ' 组完全重复的记录（日期、大类、小类、金额、备注全部相同），每组保留一条，将删除 ' + toDelete.length + ' 条。删除后无法恢复，确定吗？');
        if (!ok) return;
        let n = 0;
        for (let i = 0; i < toDelete.length; i += 100) n += await Store.removeMany('records', toDelete.slice(i, i + 100));
        this.toast('已删除 ' + n + ' 条重复记录', 'ok');
        await this.loadData();
      } catch (e) { this.toast(e.message, 'err'); }
    };

    /* --- 季节自动切换配置 --- */
    {
      const grid = el.querySelector('#season-grid');
      const nowEl = el.querySelector('#season-now');
      const refreshNow = () => { if (nowEl) nowEl.textContent = '当前：' + this.currentSeason(); };
      if (grid) {
        const cfg = this.loadSeasonConfig();
        refreshNow();
        grid.innerHTML = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(m =>
          '<div class="season-cell"><span class="sc-m">' + m + '月</span>' +
          '<select class="sc-sel" data-m="' + m + '">' +
          SEASON_TAGS.map(s => '<option value="' + s + '"' + (cfg[m] === s ? ' selected' : '') + '>' + s + '</option>').join('') +
          '</select></div>').join('');
        this.enhanceSelects(grid);
        const saveBtn = el.querySelector('#season-save');
        if (saveBtn) saveBtn.onclick = () => {
          const cfg2 = {};
          grid.querySelectorAll('.sc-sel').forEach(s => { cfg2[Number(s.dataset.m)] = s.value; });
          this.saveSeasonConfig(cfg2);
          refreshNow();
          this.toast('季节配置已保存（' + this.currentSeason() + '）', 'ok');
        };
        const applyBtn = el.querySelector('#season-apply');
        if (applyBtn) applyBtn.onclick = async () => {
          const n = await this.applySeasonStatus();
          this.toast(n ? ('已切换 ' + n + ' 件好物状态') : '没有需要切换的好物', n ? 'ok' : '');
        };
      }
    }

    /* --- 分类管理 --- */
    const ledgerSel = el.querySelector('#cfg-ledger');
    const renderCatMgr = () => {
      const lid = ledgerSel.value;
      const cats = this.catsOf(lid);
      el.querySelector('#cat-mgr').innerHTML = cats.map(c => `
        <div class="budget-row" data-catid="${c.id}">
          <div class="budget-top">
            <div class="budget-name">${esc(c.name)} <span class="badge ${c.kind === 'income' ? 'badge-green' : 'badge-blue'}">${c.kind === 'income' ? '收入' : '支出'}</span></div>
            <button class="btn btn-ghost btn-sm" data-ren>重命名</button>
            <button class="btn btn-danger btn-sm" data-delcat>删除大类</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:7px;align-items:center">
            ${(c.subs || []).map(s => '<span class="chip" style="cursor:default">' + esc(s) + ' <button data-delsub="' + esc(s) + '" style="color:var(--danger);font-weight:800">×</button></span>').join('')}
            <input placeholder="+ 小类名称" data-newsub style="width:120px;height:30px;border:1.5px dashed var(--line);border-radius:999px;padding:0 12px;background:transparent;outline:none;font-size:12.5px">
          </div>
        </div>`).join('') || '<div class="empty"><p>暂无大类，请在下方添加</p></div>';

      el.querySelectorAll('#cat-mgr [data-catid]').forEach(row => {
        const cid = row.dataset.catid;
        const cat = this.state.categories.find(c => c.id === cid);
        row.querySelector('[data-ren]').onclick = async () => {
          const v = await this.promptDialog('重命名大类', '请输入新名称', cat.name);
          if (!v) return;
          await Store.update('categories', cid, { name: v });
          // 同步更新该大类下记录的 category 字段
          for (const r of this.state.records.filter(r => r.ledger_id === cat.ledger_id && r.category === cat.name)) {
            await Store.update('records', r.id, { category: v });
          }
          this.toast('已重命名', 'ok');
          await this.loadData();
        };
        row.querySelector('[data-delcat]').onclick = async () => {
          const ok = await this.confirmDialog('删除大类', '删除「' + cat.name + '」及其 ' + (cat.subs || []).length + ' 个小类，历史记录会保留但不再显示该分类。确定吗？');
          if (!ok) return;
          await Store.remove('categories', cid);
          this.toast('已删除');
          await this.loadData();
          renderCatMgr();
        };
        row.querySelectorAll('[data-delsub]').forEach(b => {
          b.onclick = async () => {
            const s = b.dataset.delsub;
            const subs = (cat.subs || []).filter(x => x !== s);
            await Store.update('categories', cid, { subs });
            this.toast('已删除小类 ' + s);
            await this.loadData();
            renderCatMgr();
          };
        });
        const ns = row.querySelector('[data-newsub]');
        ns.onkeydown = async e => {
          if (e.key !== 'Enter') return;
          const v = ns.value.trim();
          if (!v) return;
          if ((cat.subs || []).includes(v)) return this.toast('小类已存在', 'err');
          await Store.update('categories', cid, { subs: [...(cat.subs || []), v] });
          this.toast('已添加小类 ' + v, 'ok');
          await this.loadData();
          renderCatMgr();
        };
      });
    };
    ledgerSel.onchange = () => { this.state.settingsLedgerType = this.state.ledgers.find(l => l.id === ledgerSel.value).type; renderCatMgr(); this.renderTplMgr(el); };
    renderCatMgr();

    /* --- 模板管理 --- */
    const editTpl = t => {
      let iconKey = tplIconKey(t);
      let iconManual = String(t.emoji || '').indexOf('i:') === 0;
      const m = this.openModal(`
        <div class="modal-title">编辑快捷模板<button class="icon-btn" style="display:flex" data-close>✕</button></div>
        <p style="font-size:12.5px;color:var(--muted);margin:-6px 0 12px">${esc(t.category)} · ${esc(t.sub)}</p>
        <div class="field"><label>简称（首页快捷按钮显示）</label><input id="tpl-lab" type="text" maxlength="4" value="${esc(t.label || tplShort(t))}" placeholder="如：咖啡"></div>
        <div class="field"><label>图标</label>
          <div class="icon-field">
            <button type="button" class="icon-trigger" id="tpl-icon-btn">
              <span class="icon-trigger-ico">${iconSVG(iconKey)}</span>
              <span class="icon-trigger-txt"></span>
              <span class="icon-trigger-arrow">›</span>
            </button>
            <button type="button" class="btn btn-ghost" id="tpl-icon-auto">自动</button>
          </div>
        </div>
        <div class="modal-acts">
          <button class="btn btn-ghost" data-close>取消</button>
          <button class="btn btn-primary" data-save>保存</button>
        </div>`);
      const lab = m.querySelector('#tpl-lab');
      const paintIcon = () => {
        const ico = m.querySelector('#tpl-icon-btn .icon-trigger-ico');
        const txt = m.querySelector('#tpl-icon-btn .icon-trigger-txt');
        if (ico) ico.innerHTML = iconSVG(iconKey);
        if (txt) txt.textContent = iconManual ? ((ICON_LIB[iconKey] || {}).label || '已选图标') : '自动匹配';
      };
      paintIcon();
      m.querySelector('#tpl-icon-btn').onclick = () => {
        this.openIconPicker(iconKey, key => {
          if (!key) { iconManual = false; iconKey = iconKeyForSub(t.sub, t.category); }
          else { iconManual = true; iconKey = key; }
          paintIcon();
        });
      };
      m.querySelector('#tpl-icon-auto').onclick = () => {
        iconManual = false;
        iconKey = iconKeyForSub(t.sub, t.category);
        paintIcon();
      };
      lab.focus(); lab.select();
      m.querySelector('[data-save]').onclick = async () => {
        const label = lab.value.trim();
        const emoji = iconManual ? 'i:' + iconKey : '';
        this.closeModal();
        await Store.update('templates', t.id, { label, emoji });
        this.toast('模板已更新', 'ok');
        await this.loadData();
        renderTplMgr();
      };
    };
    const renderTplMgr = () => {
      const lid = ledgerSel.value;
      const tpls = this.state.templates.filter(t => t.ledger_id === lid);
      el.querySelector('#tpl-mgr').innerHTML = tpls.length ? tpls.map(t =>
        '<span class="chip purple" style="cursor:pointer" data-tplchip="' + t.id + '" title="点击改简称 / 图标">' +
          tplIconHTML(t) + ' ' + esc(t.category) + ' · ' + esc(t.sub) +
          (t.label ? ' <span style="opacity:.7">（' + esc(t.label) + '）</span>' : '') +
          ' <button data-deltpl="' + t.id + '" style="color:var(--danger);font-weight:800">×</button>' +
        '</span>'
      ).join('') : '<span style="font-size:12.5px;color:var(--muted)">暂无模板</span>';
      el.querySelectorAll('[data-tplchip]').forEach(c => {
        c.onclick = e => {
          if (e.target.closest('[data-deltpl]')) return;
          const t = this.state.templates.find(x => x.id === c.dataset.tplchip);
          if (t) editTpl(t);
        };
      });
      el.querySelectorAll('[data-deltpl]').forEach(b => {
        b.onclick = async () => {
          await Store.remove('templates', b.dataset.deltpl);
          this.toast('已删除模板');
          await this.loadData();
          renderTplMgr();
        };
      });
      const cats = this.catsOf(lid);
      const cSel = el.querySelector('#tpl-cat'), sSel = el.querySelector('#tpl-sub');
      cSel.innerHTML = cats.map(c => '<option value="' + esc(c.name) + '">' + esc(c.name) + '</option>').join('');
      this.enhanceSelects(cSel);
      let newIconKey = '';
      const paintNewIcon = () => {
        const key = newIconKey || iconKeyForSub(sSel.value, cSel.value);
        const ico = el.querySelector('#tpl-icon-preview');
        const txt = el.querySelector('#tpl-icon-pick-txt');
        if (ico) ico.innerHTML = iconSVG(key);
        if (txt) txt.textContent = newIconKey ? ((ICON_LIB[newIconKey] || {}).label || '已选图标') : '自动图标';
      };
      const fillSubs = () => {
        const c = this.catByName(lid, cSel.value);
        sSel.innerHTML = ((c && c.subs) || []).map(s => '<option value="' + esc(s) + '">' + esc(s) + '</option>').join('');
        this.enhanceSelects(sSel);
      };
      fillSubs();
      paintNewIcon();
      cSel.onchange = () => { fillSubs(); if (!newIconKey) paintNewIcon(); };
      sSel.onchange = () => { if (!newIconKey) paintNewIcon(); };
      el.querySelector('#tpl-icon-pick').onclick = () => {
        const key = newIconKey || iconKeyForSub(sSel.value, cSel.value);
        this.openIconPicker(key, picked => {
          newIconKey = picked || '';
          paintNewIcon();
        });
      };
      el.querySelector('#add-tpl').onclick = async () => {
        const cat = cSel.value, sub = sSel.value;
        if (!cat || !sub) return;
        if (tpls.some(t => t.category === cat && t.sub === sub)) return this.toast('模板已存在', 'err');
        await Store.insert('templates', { ledger_id: lid, category: cat, sub, emoji: newIconKey ? 'i:' + newIconKey : '' });
        this.toast('模板已添加', 'ok');
        await this.loadData();
        renderTplMgr();
      };
    };
    this.renderTplMgr = renderTplMgr;
    renderTplMgr();

    /* --- 添加大类 --- */
    el.querySelector('#add-cat').onclick = async () => {
      const name = el.querySelector('#new-cat-name').value.trim();
      const kind = el.querySelector('#new-cat-kind').value;
      if (!name) return this.toast('请输入大类名称', 'err');
      if (this.catByName(ledgerSel.value, name)) return this.toast('大类已存在', 'err');
      await Store.insert('categories', { ledger_id: ledgerSel.value, name, kind, subs: [] });
      el.querySelector('#new-cat-name').value = '';
      this.toast('已添加大类 ' + name, 'ok');
      await this.loadData();
      renderCatMgr();
    };
    this.enhanceSelects(el);
  },

  /* ---------- 编辑记录弹窗 ---------- */
  editRecord(rid, ledgerId) {
    const r = this.state.records.find(x => x.id === rid);
    if (!r) return;
    const cats = this.catsOf(ledgerId);
    const ratingMeta = this.ratingInfo(r);
    let rating = ratingMeta.mag;          // 显示用星数（可能带 .5）
    let ratingRaw = r.rating || 0;        // 原始存储值：没点星就原样保存，不丢半星/负向
    const edMask = this.openModal(`
      <div class="modal-title">编辑记录<button class="icon-btn" style="display:flex" data-close>✕</button></div>
      <div class="modal-body">
      <div class="field-row">
        <div class="field"><label>大类</label><select id="ed-cat">${cats.map(c => '<option value="' + esc(c.name) + '" ' + (c.name === r.category ? 'selected' : '') + '>' + esc(c.name) + '</option>').join('')}</select></div>
        <div class="field"><label>小类</label><select id="ed-sub"></select></div>
        <div class="field"><label>日期</label><input id="ed-date" type="text" class="cal-input" readonly placeholder="选择日期" value="${esc(r.date)}" data-date="${esc(r.date)}"></div>
      </div>
      <div class="field"><label>金额（元）</label><input id="ed-amt" class="amt-input" type="number" step="0.01" value="${(Number(r.amount) || 0).toFixed(2)}"></div>
      <div class="field"><label>评分</label><div class="stars" id="ed-stars">${[1, 2, 3, 4, 5].map(v => '<button type="button" data-v="' + v + '" class="' + (v <= rating ? 'on' : '') + '">★</button>').join('')}</div></div>
      <div class="field"><label>描述</label><input id="ed-note" type="text" value="${esc(r.note || '')}"></div>
      <div class="field"><label>备注</label><textarea id="ed-remark" rows="2">${esc(r.remark || '')}</textarea></div>
      <div class="field-row">
        <div class="field"><label>购买平台</label><input id="ed-platform" type="text" value="${esc(r.purchase_platform || '')}" placeholder="如 淘宝 / 京东"></div>
        <div class="field"><label>属性</label><input id="ed-attr" type="text" value="${esc(r.attribute || '')}" placeholder="如 黑色 128G"></div>
      </div>
      <div class="field"><label>标记</label>
        <label class="fav-check"><input type="checkbox" id="ed-rental" ${r.rental ? 'checked' : ''}><span class="fav-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5 9.5 18 20 6.5"/></svg></span>归入出租屋账本</label>
      </div>
      <div class="field"><label>心仪物品</label>
        <label class="fav-check"><input type="checkbox" id="ed-fav" ${r.favorite ? 'checked' : ''}><span class="fav-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5 9.5 18 20 6.5"/></svg></span>收入好物仓库</label>
      </div>
      <div class="field" id="ed-tags-field" style="display:none"><label>好物标签（可多选）</label>
        <div class="tag-picker" id="ed-tagpicker">${this.goodsTagPickerHTML()}</div>
      </div>
      <div class="field" id="ed-img-field" style="display:none"><label>图片（可多张）</label>
        <div class="rec-img-grid" id="ed-img-grid"></div>
        <div style="display:flex;gap:8px;margin-top:8px">
          <button class="btn btn-ghost btn-sm" id="ed-img-up" type="button">上传图片</button>
          <button class="btn btn-ghost btn-sm" id="ed-img-link" type="button">图片链接</button>
        </div>
      </div>
      </div>
      <div class="modal-foot">
        <div class="modal-acts">
          <button class="btn btn-danger" id="ed-del" style="margin-right:auto">删除</button>
          <button class="btn btn-ghost" data-close>取消</button>
          <button class="btn btn-primary" id="ed-save">保存</button>
        </div>
      </div>
    `, false, 'edit-modal', 'form-mask');

    const catSel = document.getElementById('ed-cat'), subSel = document.getElementById('ed-sub');
    const fillSubs = (keep) => {
      const c = this.catByName(ledgerId, catSel.value);
      subSel.innerHTML = ((c && c.subs) || []).map(s => '<option value="' + esc(s) + '" ' + (s === keep ? 'selected' : '') + '>' + esc(s) + '</option>').join('');
      this.enhanceSelects(subSel);
    };
    fillSubs(r.sub);
    catSel.onchange = () => fillSubs();
    this.enhanceSelects(document.getElementById('modal-root'));
    // 好物标签：回显已选 + 勾选仓库时显示面板/图片
    const favEl = document.getElementById('ed-fav');
    recTags(r).forEach(t => {
      const box = document.querySelector('#ed-tagpicker input[value="' + t.replace(/"/g, '\\"') + '"]');
      if (box) box.checked = true;
    });
    this.bindFavTags(favEl, document.getElementById('ed-tags-field'), '#ed-tagpicker');
    const imgField = document.getElementById('ed-img-field');
    const imgGrid = document.getElementById('ed-img-grid');
    const imgUp = document.getElementById('ed-img-up');
    let edImgs = this.recImages(r);
    const renderImgGrid = () => {
      imgGrid.innerHTML = edImgs.length
        ? edImgs.map((src, i) => '<div class="ri-cell"><img src="' + esc(this.cardThumbOf(src) || src) + '" alt=""><button type="button" class="ri-del" data-i="' + i + '" title="删除这张">✕</button></div>').join('')
        : '<span class="ph">暂无图片</span>';
      imgGrid.querySelectorAll('.ri-del').forEach(b => {
        b.onclick = async () => {
          if (Store.missingCol('records', 'images')) { this.toast('请先到设置页补一次建表 SQL（补 images 列）'); return; }
          const i = Number(b.dataset.i);
          const next = edImgs.filter((_, k) => k !== i);
          const ok = await Store.update('records', rid, { images: next });
          if (ok === false) { this.toast('删除失败，请重试'); return; }
          edImgs = next;
          r.images = next;
          renderImgGrid();
          this.toast('图片已删除', 'ok');
        };
      });
    };
    const syncImgField = () => { if (imgField) imgField.style.display = favEl.checked ? '' : 'none'; };
    favEl.addEventListener('change', syncImgField);
    syncImgField();
    renderImgGrid();
    // 图片懒加载：弹窗先开、图片后补（本记录只会拉一次）
    const ensureEdImgs = async () => {
      if (r._imgLoaded === true) return true;
      await this.ensureImages([r]);
      edImgs = this.recImages(r);
      renderImgGrid();
      return r._imgLoaded === true;
    };
    ensureEdImgs();
    imgUp.onclick = async () => {
      if (Store.missingCol('records', 'images')) { this.toast('请先到设置页补一次建表 SQL（补 images 列）'); return; }
      // 原图没取到就别写库：否则会用空数组把已存的图片链接覆盖掉
      if (!(await ensureEdImgs())) { this.toast('图片信息还没加载出来，请稍后重试', 'err'); return; }
      this.toast('图片处理中…');
      const added = await this.pickImages();
      if (!added.length) return;
      const next = [...edImgs, ...added];
      const ok = await Store.update('records', rid, { images: next });
      if (ok === false) { this.toast('图片保存失败，请重试'); return; }
      edImgs = next;
      r.images = next;
      renderImgGrid();
      this.toast('已添加 ' + added.length + ' 张图片', 'ok');
    };
    const edDate = document.getElementById('ed-date');
    edDate.onclick = () => this.openCalendar(edDate);
    // 备注 textarea：高度随内容自适应
    const remarkEl = document.getElementById('ed-remark');
    const fitRemark = () => { remarkEl.style.height = 'auto'; remarkEl.style.height = Math.max(64, remarkEl.scrollHeight) + 'px'; };
    remarkEl.addEventListener('input', fitRemark);
    fitRemark();
    // 滚动条：滚动时显示浅灰细线，停止后隐藏（弹窗主滚动条 + 好物标签框）
    const bindThinScroll = (elm) => {
      if (!elm) return;
      let tm = null;
      elm.addEventListener('scroll', () => {
        elm.classList.add('mscrolling');
        clearTimeout(tm);
        tm = setTimeout(() => elm.classList.remove('mscrolling'), 900);
      }, { passive: true });
    };
    bindThinScroll(edMask && edMask.querySelector('.modal-body'));
    bindThinScroll(document.getElementById('ed-tagpicker'));
    document.getElementById('ed-img-link').onclick = async () => {
      // 同上：先补齐全量图片再追加链接，没取到就不写，避免覆盖已有链接
      if (!(await ensureEdImgs())) { this.toast('图片信息还没加载出来，请稍后重试', 'err'); return; }
      this.addImageLink(rid, edImgs, next => { edImgs = next; r.images = next; renderImgGrid(); });
    };
    document.querySelectorAll('#ed-stars button').forEach(b => {
      b.onclick = () => {
        const v = Number(b.dataset.v);
        rating = rating === v ? 0 : v;
        ratingRaw = this.encodeRating(rating, ratingMeta.neg);
        document.querySelectorAll('#ed-stars button').forEach(x => x.classList.toggle('on', Number(x.dataset.v) <= rating));
      };
    });
    document.getElementById('ed-del').onclick = async () => {
      const ok = await this.confirmDialog('删除记录', '确定删除这笔账单吗？删除后不可恢复。');
      if (!ok) return; // 取消：底层编辑窗原样保持（栈式弹窗，无需重开）
      this.closeModal(); // 关掉底层编辑窗（确认框已被 confirmDialog 关闭）
      this.optimisticRemove(rid);
      this.toast('已删除', 'ok');
    };
    document.getElementById('ed-save').onclick = async () => {
      const amount = parseFloat(document.getElementById('ed-amt').value);
      if (!amount || !isFinite(amount)) return this.toast('请输入正确金额', 'err');
      const fav = document.getElementById('ed-fav').checked;
      const patch = {
        category: catSel.value, sub: subSel.value, amount,
        date: document.getElementById('ed-date').dataset.date || r.date,
        note: document.getElementById('ed-note').value.trim(),
        remark: document.getElementById('ed-remark').value.trim(),
        favorite: fav,
        tags: fav ? this.pickedTags('#ed-tagpicker') : [],
        rental: document.getElementById('ed-rental').checked,
        rating: ratingRaw, kind: this.kindOf(ledgerId, catSel.value),
        purchase_platform: document.getElementById('ed-platform').value.trim(),
        attribute: document.getElementById('ed-attr').value.trim()
      };
      // 图片还没取到就不要回写 images，否则一次普通编辑就会把已存的图片链接冲成空
      if (r._imgLoaded === true) patch.images = edImgs;
      try {
        await Store.update('records', rid, patch);
        this.touchQuickMru(catSel.value, subSel.value); // 快捷条：最近使用的排最前
        this.refreshQuickBar(ledgerId);
        const rec = this.state.records.find(x => x.id === rid);
        if (rec) Object.assign(rec, patch);
        this.refreshLedgerPane(); // 即时刷新日历/列表
        this.closeModal();
        this.toast('已保存修改', 'ok');
        this._cacheSnapshot(); // 只落本地快照，不再整表重拉
      } catch (e) { this.toast(e.message, 'err'); }
    };
  },

  /* ---------- 自定义日历（日 / 月 / 年 三级联动，替代浏览器原生日期控件） ---------- */
  openCalendar(inp, mode) {
    mode = mode || inp.dataset.calMode || 'day';
    if (this._cal && this._cal.inp === inp) { this.closeCalendar(); return; }
    this.closeCalendar();
    const now = new Date();
    const c = {
      inp: inp, mode: mode,
      view: mode === 'day' ? 'day' : (mode === 'month' ? 'month' : 'year'),
      y: now.getFullYear(), m: now.getMonth() + 1,
      selY: now.getFullYear(), selM: now.getMonth() + 1, selD: now.getDate(),
      yBase: 2000
    };
    let raw = '';
    if (mode === 'day') raw = String(inp.dataset.date || '').trim();
    else if (mode === 'month') raw = String(inp.dataset.month || '').trim();
    else raw = String(inp.dataset.year || '').trim();
    if (!raw && inp.value) raw = String(inp.value).trim();
    const p = raw.split('-');
    const py = parseInt(p[0], 10), pm = parseInt(p[1], 10), pd = parseInt(p[2], 10);
    if (py) { c.selY = py; c.y = py; }
    if (pm) { c.selM = pm; c.m = pm; }
    if (pd) c.selD = pd;
    c.yBase = 2000 + Math.floor((c.y - 2000) / 12) * 12;
    this._cal = c;
    const pop = document.createElement('div');
    pop.className = 'cal-pop';
    pop.id = 'cal-pop';
    document.body.appendChild(pop);
    this._renderCal();
    this._positionCal();

    this._calOutside = (e) => {
      if (!pop.contains(e.target) && e.target !== inp) this.closeCalendar();
    };
    this._calKey = (e) => { if (e.key === 'Escape') this.closeCalendar(); };
    this._calRepos = () => { if (this._cal) this._positionCal(); };
    setTimeout(() => {
      document.addEventListener('mousedown', this._calOutside, true);
      document.addEventListener('keydown', this._calKey, true);
      window.addEventListener('resize', this._calRepos);
      window.addEventListener('scroll', this._calRepos, true);
    }, 0);
  },

  _positionCal() {
    const pop = document.getElementById('cal-pop');
    if (!pop || !this._cal) return;
    const r = this._cal.inp.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    let left = Math.min(Math.max(8, r.left), window.innerWidth - pw - 8);
    let top = r.bottom + 8;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 8);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  },

  closeCalendar() {
    const pop = document.getElementById('cal-pop');
    if (pop) pop.remove();
    if (this._calOutside) { document.removeEventListener('mousedown', this._calOutside, true); this._calOutside = null; }
    if (this._calKey) { document.removeEventListener('keydown', this._calKey, true); this._calKey = null; }
    if (this._calRepos) { window.removeEventListener('resize', this._calRepos); window.removeEventListener('scroll', this._calRepos, true); this._calRepos = null; }
    this._cal = null;
  },

  _calCommit(kind, val) {
    const inp = this._cal.inp;
    if (kind === 'day') { inp.dataset.date = val; inp.value = val; }
    else if (kind === 'month') { inp.dataset.month = val; inp.value = val; }
    else { inp.dataset.year = val; inp.value = val; }
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    this.closeCalendar();
  },

  _renderCal() {
    const pop = document.getElementById('cal-pop');
    if (!pop || !this._cal) return;
    const cal = this._cal;
    const today = todayStr();
    const pad = n => String(n).padStart(2, '0');
    const mkDate = (yy, mm, dd) => {
      const dt = new Date(yy, mm - 1, dd);
      return dt.getFullYear() + '-' + pad(dt.getMonth() + 1) + '-' + pad(dt.getDate());
    };
    const chev = d => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">' +
      (d < 0 ? '<path d="m15 5-7 7 7 7"/>' : '<path d="m9 5 7 7-7 7"/>') + '</svg>';

    let head = '', body = '';
    if (cal.view === 'day') {
      head = '<button type="button" class="cal-nav" data-nav="-1">' + chev(-1) + '</button>' +
        '<button type="button" class="cal-title" data-goto="month">' + cal.y + ' 年 ' + cal.m + ' 月</button>' +
        '<button type="button" class="cal-nav" data-nav="1">' + chev(1) + '</button>';
      const startDow = (new Date(cal.y, cal.m - 1, 1).getDay() + 6) % 7; // 周一为一周开始
      const dim = new Date(cal.y, cal.m, 0).getDate();
      const prevDim = new Date(cal.y, cal.m - 1, 0).getDate();
      const cells = [];
      for (let i = 0; i < 42; i++) {
        const d = i - startDow + 1;
        if (d < 1) cells.push({ d: prevDim + d, out: true, key: mkDate(cal.y, cal.m - 1, prevDim + d) });
        else if (d > dim) cells.push({ d: d - dim, out: true, key: mkDate(cal.y, cal.m + 1, d - dim) });
        else cells.push({ d, out: false, key: mkDate(cal.y, cal.m, d) });
      }
      const selKey = mkDate(cal.selY, cal.selM, cal.selD);
      body = '<div class="cal-grid">' +
        ['一', '二', '三', '四', '五', '六', '日'].map(w => '<div class="cal-wd">' + w + '</div>').join('') +
        cells.map(c => '<button type="button" class="cal-cell' + (c.out ? ' out' : '') + (c.key === today ? ' today' : '') + (c.key === selKey ? ' sel' : '') + '" data-key="' + c.key + '">' + c.d + '</button>').join('') +
        '</div>' +
        '<div class="cal-foot"><button type="button" class="cal-today-btn" data-quick="0">今天</button><button type="button" class="cal-today-btn" data-quick="1">昨天</button><button type="button" class="cal-today-btn" data-quick="2">前天</button></div>';
    } else if (cal.view === 'month') {
      head = '<button type="button" class="cal-nav" data-nav="-1">' + chev(-1) + '</button>' +
        '<button type="button" class="cal-title" data-goto="year">' + cal.y + ' 年</button>' +
        '<button type="button" class="cal-nav" data-nav="1">' + chev(1) + '</button>';
      let cells = '';
      for (let i = 1; i <= 12; i++) {
        const on = (cal.selY === cal.y && cal.selM === i);
        cells += '<button type="button" class="cal-cell cal-mcell' + (on ? ' sel' : '') + '" data-mon="' + i + '">' + i + ' 月</button>';
      }
      body = '<div class="cal-mgrid">' + cells + '</div>' +
        '<div class="cal-foot"><button type="button" class="cal-today-btn" data-gomon="1">本月</button></div>';
    } else {
      head = '<button type="button" class="cal-nav" data-nav="-1">' + chev(-1) + '</button>' +
        '<div class="cal-title cal-title-static">' + cal.yBase + ' - ' + (cal.yBase + 11) + '</div>' +
        '<button type="button" class="cal-nav" data-nav="1">' + chev(1) + '</button>';
      let cells = '';
      for (let i = 0; i < 12; i++) {
        const yy = cal.yBase + i;
        const on = (cal.selY === yy);
        cells += '<button type="button" class="cal-cell cal-ycell' + (on ? ' sel' : '') + '" data-year="' + yy + '">' + yy + '</button>';
      }
      body = '<div class="cal-ygrid">' + cells + '</div>' +
        '<div class="cal-foot"><button type="button" class="cal-today-btn" data-goyear="1">今年</button></div>';
    }

    pop.innerHTML = '<div class="cal-card"><div class="cal-head">' + head + '</div>' + body + '</div>';

    // 左右箭头：日视图切月 / 月视图切年 / 年视图切年段
    pop.querySelectorAll('[data-nav]').forEach(b => {
      b.onclick = () => {
        const d = Number(b.dataset.nav);
        const c = this._cal;
        if (c.view === 'day') {
          const dt = new Date(c.y, c.m - 1 + d, 1);
          c.y = dt.getFullYear();
          c.m = dt.getMonth() + 1;
        } else if (c.view === 'month') {
          c.y += d;
        } else {
          c.yBase += d * 12;
          c.y = c.yBase;
        }
        this._renderCal();
      };
    });
    // 标题联动：日 → 月 → 年
    pop.querySelectorAll('[data-goto]').forEach(b => {
      b.onclick = () => {
        this._cal.view = b.dataset.goto;
        this._renderCal();
      };
    });
    // 选日
    pop.querySelectorAll('[data-key]').forEach(c => {
      c.onclick = () => { this._calCommit('day', c.dataset.key); };
    });
    // 选月
    pop.querySelectorAll('[data-mon]').forEach(c => {
      c.onclick = () => {
        const mm = Number(c.dataset.mon);
        const cc = this._cal;
        if (cc.mode === 'month') { this._calCommit('month', cc.y + '-' + pad(mm)); return; }
        cc.selY = cc.y; cc.selM = mm; cc.m = mm;
        cc.view = 'day';
        this._renderCal();
      };
    });
    // 选年
    pop.querySelectorAll('[data-year]').forEach(c => {
      c.onclick = () => {
        const yy = Number(c.dataset.year);
        const cc = this._cal;
        if (cc.mode === 'year') { this._calCommit('year', String(yy)); return; }
        cc.selY = yy; cc.y = yy;
        cc.view = 'month';
        this._renderCal();
      };
    });
    // 快捷选项：今天 / 昨天 / 前天（方便补记）
    pop.querySelectorAll('[data-quick]').forEach(b => {
      b.onclick = () => {
        const d = new Date();
        d.setDate(d.getDate() - Number(b.dataset.quick));
        this._calCommit('day', d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()));
      };
    });
    // 本月
    pop.querySelectorAll('[data-gomon]').forEach(b => {
      b.onclick = () => {
        const cc = this._cal;
        const now = new Date();
        if (cc.mode === 'month') { this._calCommit('month', now.getFullYear() + '-' + pad(now.getMonth() + 1)); return; }
        cc.selY = now.getFullYear(); cc.selM = now.getMonth() + 1;
        cc.y = cc.selY; cc.m = cc.selM; cc.view = 'day';
        this._renderCal();
      };
    });
    // 今年
    pop.querySelectorAll('[data-goyear]').forEach(b => {
      b.onclick = () => {
        const cc = this._cal;
        const now = new Date().getFullYear();
        if (cc.mode === 'year') { this._calCommit('year', String(now)); return; }
        cc.selY = now; cc.y = now; cc.view = 'month';
        this._renderCal();
      };
    });
  },

  /* ---------- 账单卡片右键菜单（删除） ---------- */
  openRecMenu(x, y, rid) {
    this.closeRecMenu();
    const r = this.state.records.find(v => v.id === rid);
    if (!r) return;
    const menu = document.createElement('div');
    menu.className = 'rec-menu';
    menu.id = 'rec-menu';
    menu.innerHTML = '<button type="button" class="rec-menu-item danger" data-act="del"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/></svg>删除该账单</button>';
    document.body.appendChild(menu);
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    menu.style.left = Math.max(8, Math.min(x, window.innerWidth - mw - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(y, window.innerHeight - mh - 8)) + 'px';
    menu.querySelector('[data-act="del"]').onclick = async () => {
      this.closeRecMenu();
      const ok = await this.confirmDialog('删除账单', '确定删除「' + (r.sub || r.category) + '」' + fmtMoney(r.amount) + ' 这笔吗？删除后无法恢复。');
      if (!ok) return;
      this.optimisticRemove(rid);
      this.toast('已删除');
    };
    this._recMenuOut = (e) => { if (!menu.contains(e.target)) this.closeRecMenu(); };
    this._recMenuKey = (e) => { if (e.key === 'Escape') this.closeRecMenu(); };
    setTimeout(() => {
      document.addEventListener('mousedown', this._recMenuOut, true);
      document.addEventListener('keydown', this._recMenuKey, true);
    }, 0);
  },
  closeRecMenu() {
    const m = document.getElementById('rec-menu');
    if (m) m.remove();
    if (this._recMenuOut) { document.removeEventListener('mousedown', this._recMenuOut, true); this._recMenuOut = null; }
    if (this._recMenuKey) { document.removeEventListener('keydown', this._recMenuKey, true); this._recMenuKey = null; }
  },

  /* ---------- 账单卡片拖拽改期 ---------- */
  bindRecDrag(el) {
    if (!el || el._dragBound) return;
    el._dragBound = true;
    let sx = 0, sy = 0, gx = 0, gy = 0, started = false, clone = null, overCol = null, timer = null;
    const clearOver = () => {
      document.querySelectorAll('.wk-col.drop-target, .m2cell.drop-target').forEach(c => c.classList.remove('drop-target'));
      overCol = null;
    };
    const placeGhost = (x, y) => {
      if (!clone) return;
      clone.style.left = (x - gx) + 'px';
      clone.style.top = (y - gy) + 'px';
      const t = document.elementFromPoint ? document.elementFromPoint(x, y) : null;
      const col = t && t.closest ? t.closest('.wk-col:not(.out), .m2cell:not(.out)') : null;
      if (col !== overCol) {
        clearOver();
        overCol = col;
        if (col) col.classList.add('drop-target');
      }
    };
    const start = (x, y) => {
      started = true;
      const rect = el.getBoundingClientRect();
      gx = sx - rect.left; gy = sy - rect.top;
      clone = el.cloneNode(true);
      clone.classList.add('drag-ghost');
      clone.style.width = rect.width + 'px';
      document.body.appendChild(clone);
      el.classList.add('dragging');
      el.style.pointerEvents = 'none';
      el.style.touchAction = 'none';
      window.addEventListener('touchmove', blockTouch, { passive: false });
      placeGhost(x, y);
    };
    const blockTouch = (e) => { if (started) e.preventDefault(); };
    const finish = (commit) => {
      if (timer) { clearTimeout(timer); timer = null; }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('touchmove', blockTouch);
      document.removeEventListener('keydown', onKey);
      if (clone) { clone.remove(); clone = null; }
      el.classList.remove('dragging');
      el.style.pointerEvents = '';
      el.style.touchAction = '';
      const target = overCol;
      clearOver();
      const wasStarted = started;
      started = false;
      if (wasStarted) el._skipClick = true; // 只要真正拖拽过（含 Esc/取消/无目标），后续 click 一律不触发编辑
      if (!wasStarted || !commit || !target) return; // 未真正拖动 / 松手时无目标格子 / Esc → 取消
      this.changeRecDate(el.dataset.rid, target.dataset.date);
    };
    function onMove(e) {
      if (!started) {
        const dx = e.clientX - sx, dy = e.clientY - sy;
        if (e.pointerType === 'touch') {
          if (Math.hypot(dx, dy) > 10) { if (timer) { clearTimeout(timer); timer = null; } finish(false); } // 手指移动 = 页面滚动，放弃拖拽
          return;
        }
        if (Math.hypot(dx, dy) > 6) start(e.clientX, e.clientY);
        return;
      }
      e.preventDefault();
      placeGhost(e.clientX, e.clientY);
    }
    function onUp() { finish(true); }
    function onCancel() { finish(false); } // 手势被浏览器中断（如滚动接管）→ 取消，不改期
    function onKey(e) { if (e.key === 'Escape') finish(false); }
    el.addEventListener('pointerdown', e => {
      if (e.button !== 0 || (e.target.closest && e.target.closest('button'))) return;
      sx = e.clientX; sy = e.clientY; started = false;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      document.addEventListener('keydown', onKey);
      if (e.pointerType === 'touch') {
        timer = setTimeout(() => { timer = null; if (!started) start(sx, sy); }, 350); // 触屏长按 350ms 才进入拖拽，避免和滚动冲突
      }
    });
  },
  async changeRecDate(rid, date) {
    const r = this.state.records.find(v => v.id === rid);
    if (!r || !date || r.date === date) return;
    try {
      await Store.update('records', rid, { date });
      this.toast('已改期到 ' + date.slice(5).replace('-', '/'), 'ok');
      await this.loadData();
    } catch (e) { this.toast(e.message, 'err'); }
  },

  /* ---------- 弹窗 / 提示 ---------- */
  /* ---------- 统一自定义下拉菜单（替代原生 select） ---------- */
  enhanceSelects(root) {
    root = root || document;
    const scope = (typeof root.querySelectorAll === 'function') ? root : document;
    scope.querySelectorAll('select').forEach(sel => {
      if (!sel._csel) this.buildCsel(sel);
      else this.syncCsel(sel);
    });
    this._cselGc();
  },
  buildCsel(sel) {
    const wrap = document.createElement('div');
    wrap.className = 'csel';
    // 复制布局相关内联样式（flex / min-width / width 等）到外层，保持原排版
    const style = sel.getAttribute('style') || '';
    const take = ['flex', 'flex-grow', 'flex-shrink', 'flex-basis', 'min-width', 'width', 'max-width'];
    const picked = take.map(p => {
      const m = style.match(new RegExp(p.replace('-', '\\-') + '\\s*:\\s*([^;]+)', 'i'));
      return m ? p + ':' + m[1].trim() : null;
    }).filter(Boolean);
    if (picked.length) wrap.setAttribute('style', picked.join(';'));

    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    sel.classList.add('csel-native');
    sel.style.cssText = ''; // 原内联视觉样式已隐藏，清空避免干扰

    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'csel-btn'; btn.tabIndex = 0;
    const val = document.createElement('span'); val.className = 'csel-val';
    const arrow = document.createElement('span'); arrow.className = 'csel-arrow';
    arrow.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
    btn.appendChild(val); btn.appendChild(arrow);

    const pop = document.createElement('div'); pop.className = 'csel-pop';
    const opts = document.createElement('div'); opts.className = 'csel-opts';
    pop.appendChild(opts);
    wrap.appendChild(btn);
    // 下拉浮层挂到 body：避免被弹窗的 overflow 裁掉
    document.body.appendChild(pop);
    pop._sel = sel;

    sel._csel = { wrap, btn, val, pop, opts };

    btn.addEventListener('click', e => { e.stopPropagation(); this.toggleCsel(sel); });
    btn.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.openCsel(sel); }
    });
    opts.addEventListener('click', e => {
      const opt = e.target.closest('.csel-opt');
      if (!opt) return;
      sel.value = opt.dataset.value;
      this.syncCsel(sel);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      this.closeAllCsel(sel);
      this.enhanceSelects(document); // 同步依赖项（如小类随大类联动）
    });

    this.syncCsel(sel);
    this._bindCselGlobalOnce();
  },
  syncCsel(sel) {
    const o = sel._csel; if (!o) return;
    const cur = sel.value;
    let text = '';
    if (sel.selectedOptions && sel.selectedOptions.length) text = sel.selectedOptions[0].textContent;
    else if (sel.options.length) text = sel.options[0].textContent;
    o.val.textContent = text || '请选择';
    o.opts.innerHTML = '';
    Array.from(sel.options).forEach(op => {
      const d = document.createElement('div');
      d.className = 'csel-opt' + (op.value === cur ? ' sel' : '');
      d.dataset.value = op.value;
      d.textContent = op.textContent;
      o.opts.appendChild(d);
    });
    if (o.wrap.classList.contains('open')) {
      const selOpt = o.opts.querySelector('.csel-opt.sel');
      if (selOpt) selOpt.scrollIntoView({ block: 'nearest' });
      this._positionCsel(sel);
    }
  },
  toggleCsel(sel) {
    const o = sel._csel;
    if (o && o.wrap.classList.contains('open')) {
      o.wrap.classList.remove('open');
      if (o.pop) o.pop.classList.remove('show');
    } else {
      this.openCsel(sel);
    }
  },
  openCsel(sel) {
    this.closeAllCsel(sel);
    const o = sel._csel;
    if (!o || !o.pop || !document.body.contains(o.pop)) return;
    o.wrap.classList.add('open');
    o.pop.classList.add('show');
    this._positionCsel(sel);
    const selOpt = o.opts.querySelector('.csel-opt.sel');
    if (selOpt) selOpt.scrollIntoView({ block: 'nearest' });
  },
  _positionCsel(sel) {
    const o = sel && sel._csel;
    if (!o || !o.pop || !o.pop.classList.contains('show')) return;
    const r = o.btn.getBoundingClientRect();
    const pop = o.pop;
    pop.style.minWidth = Math.round(r.width) + 'px';
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    const vw = window.innerWidth, vh = window.innerHeight;
    let left = Math.max(8, Math.min(r.left, vw - pw - 8));
    const spaceBelow = vh - r.bottom - 12;
    const spaceAbove = r.top - 12;
    let top = (spaceBelow >= ph || spaceBelow >= spaceAbove) ? r.bottom + 6 : r.top - 6 - ph;
    top = Math.max(8, Math.min(top, vh - ph - 8));
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  },
  _cselGc() {
    // 弹窗关闭后清掉已脱离文档的下拉浮层
    document.querySelectorAll('.csel-pop').forEach(p => {
      if (!p._sel || !document.contains(p._sel)) p.remove();
    });
  },
  closeAllCsel(except) {
    const exWrap = except && except._csel ? except._csel.wrap : null;
    document.querySelectorAll('.csel.open').forEach(w => { if (w !== exWrap) w.classList.remove('open'); });
    document.querySelectorAll('.csel-pop.show').forEach(p => {
      if (!except || p._sel !== except) p.classList.remove('show');
    });
  },
  _bindCselGlobalOnce() {
    if (this._cselBound) return; this._cselBound = true;
    document.addEventListener('click', () => this.closeAllCsel());
    document.addEventListener('keydown', e => { if (e.key === 'Escape') this.closeAllCsel(); });
    const reposition = () => document.querySelectorAll('.csel.open').forEach(w => { const s = w.querySelector('select'); if (s) this._positionCsel(s); });
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
  },

  /* 弹窗打开时冻结背景页面，滚轮在弹窗内滚动到边界也不再穿透到背景 */
  bindModalScrollGuard() {
    document.addEventListener('wheel', e => {
      const root = document.getElementById('modal-root');
      if (!root || !root.children.length) return;
      // 横向滚动（表格/长标题）交给元素自己处理
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      let el = e.target;
      while (el && el.nodeType === 1) {
        const cs = getComputedStyle(el);
        if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1) {
          const down = e.deltaY > 0;
          const atTop = el.scrollTop <= 0;
          const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
          // 内部还能滚就放行；到顶/到底则拦下，避免带动背景
          if ((down && !atBottom) || (!down && !atTop)) return;
          e.preventDefault();
          return;
        }
        if (el === document.body) break;
        el = el.parentElement;
      }
      e.preventDefault();
    }, { passive: false });
  },

  /* 有无弹窗时同步锁定/解锁背景滚动（嵌套弹窗按层级判断） */
  syncModalLock() {
    const root = document.getElementById('modal-root');
    const has = !!(root && root.children.length);
    document.documentElement.classList.toggle('has-modal', has);
    document.body.classList.toggle('has-modal', has);
  },

  openModal(html, wide, cls, maskCls) {
    // 栈式弹窗：不再预清空，支持嵌套（如在编辑弹窗内再弹输入框）；后开的叠在上层
    const root = document.getElementById('modal-root');
    const mask = document.createElement('div');
    mask.className = 'modal-mask' + (maskCls ? ' ' + maskCls : '');
    mask.innerHTML = '<div class="modal' + (wide ? ' wide' : '') + (cls ? ' ' + cls : '') + '">' + html + '</div>';
    mask.onclick = e => { if (e.target === mask) this.closeModal(); };
    mask.querySelectorAll('[data-close]').forEach(b => b.onclick = () => this.closeModal());
    root.appendChild(mask);
    this.syncModalLock();
    return mask;
  },
  closeModal() {
    // 只关最顶层弹窗（嵌套时底层编辑弹窗保持打开）
    const root = document.getElementById('modal-root');
    if (root.lastElementChild) root.lastElementChild.remove();
    this.closeAllCsel();
    this._cselGc();
    this.syncModalLock();
  },

  /* 小类图标选择器：选中后回调 key；传空字符串表示按小类自动匹配 */
  openIconPicker(selectedKey, onPick) {
    const selected = ICON_LIB[selectedKey] ? selectedKey : 'tag';
    const keys = Object.keys(ICON_LIB);
    const m = this.openModal(`
      <div class="modal-title">选择图标<button class="icon-btn" style="display:flex" data-close>✕</button></div>
      <p class="icon-picker-tip">灰金线性图标，自动跟随按钮文字颜色</p>
      <div class="icon-picker">
        ${keys.map(k => '<button type="button" class="icon-opt' + (k === selected ? ' on' : '') + '" data-icon="' + k + '" title="' + esc(ICON_LIB[k].label) + '">' + iconSVG(k, 'ui-ico') + '<span>' + esc(ICON_LIB[k].label) + '</span></button>').join('')}
      </div>
      <div class="modal-acts">
        <button type="button" class="btn btn-ghost" data-auto>自动匹配</button>
        <button type="button" class="btn btn-ghost" data-close>取消</button>
      </div>`, true);
    m.querySelectorAll('[data-icon]').forEach(b => {
      b.onclick = () => {
        this.closeModal();
        if (typeof onPick === 'function') onPick(b.dataset.icon);
      };
    });
    m.querySelector('[data-auto]').onclick = () => {
      this.closeModal();
      if (typeof onPick === 'function') onPick('');
    };
  },

  confirmDialog(title, msg) {
    return new Promise(resolve => {
      const m = this.openModal(`
        <div class="modal-title">${esc(title)}<button class="icon-btn" style="display:flex" data-close>✕</button></div>
        <p style="font-size:13.5px;color:var(--muted)">${esc(msg)}</p>
        <div class="modal-acts">
          <button class="btn btn-ghost" data-no>取消</button>
          <button class="btn btn-primary" data-yes>确定</button>
        </div>`);
      m.querySelector('[data-no]').onclick = () => { this.closeModal(); resolve(false); };
      m.querySelector('[data-yes]').onclick = () => { this.closeModal(); resolve(true); };
      m.querySelector('[data-close]').onclick = () => { this.closeModal(); resolve(false); };
    });
  },

  promptDialog(title, msg, def) {
    return new Promise(resolve => {
      const m = this.openModal(`
        <div class="modal-title">${esc(title)}<button class="icon-btn" style="display:flex" data-close>✕</button></div>
        <div class="field"><label>${esc(msg)}</label><input id="prm-val" type="text" value="${esc(def || '')}"></div>
        <div class="modal-acts">
          <button class="btn btn-ghost" data-no>取消</button>
          <button class="btn btn-primary" data-yes>确定</button>
        </div>`);
      const inp = m.querySelector('#prm-val');
      inp.focus(); inp.select();
      m.querySelector('[data-no]').onclick = () => { this.closeModal(); resolve(null); };
      m.querySelector('[data-close]').onclick = () => { this.closeModal(); resolve(null); };
      m.querySelector('[data-yes]').onclick = () => { this.closeModal(); resolve(inp.value.trim() || null); };
    });
  },

  toast(msg, type) {
    const root = document.getElementById('toast-root');
    const t = document.createElement('div');
    t.className = 'toast' + (type ? ' ' + type : '');
    t.textContent = msg;
    root.appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, 2400);
    setTimeout(() => t.remove(), 2800);
  }
};

/* ============ 建表 SQL ============ */
const SQL_SCHEMA = `-- ============================================================
-- 财务管家 · Supabase 建表脚本（单语句兼容版）
-- 你的项目执行通道一次只接受一条 SQL（多语句报 Only singular query allowed）
-- 因此分两步运行，每步都是单条语句：
--
--   第 1 步：把本文件全部内容粘贴进 SQL Editor，点 Run（无输出即成功）
--   第 2 步：新建查询，粘贴下面这一行，点 Run，看到 done 即建表成功
--       select public.setup_finance_tables();
--
-- 幂等安全：重复执行不会报错，只会补齐缺失的表/列/策略。
-- ============================================================
create or replace function public.setup_finance_tables() returns text
language plpgsql
as $fn$
begin
  execute $ddl$ create table if not exists ledgers (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    name text not null,
    type text not null default 'personal',
    kind text not null default '',
    icon text not null default '',
    color text not null default '',
    sort integer not null default 0,
    archived boolean not null default false,
    created_at timestamptz not null default now()
  ) $ddl$;

  execute $ddl$ create table if not exists categories (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    ledger_id uuid not null references ledgers(id) on delete cascade,
    name text not null,
    kind text not null default 'expense',
    subs jsonb not null default '[]'::jsonb,
    icon text not null default '',
    sort integer not null default 0,
    created_at timestamptz not null default now()
  ) $ddl$;

  execute $ddl$ create table if not exists records (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    ledger_id uuid not null references ledgers(id) on delete cascade,
    category text not null default '',
    sub text not null default '',
    amount numeric not null default 0,
    note text not null default '',
    favorite boolean not null default false,
    rating integer not null default 0,
    date text not null default '',
    image text,
    kind text not null default 'expense',
    status text not null default '',
    images text[] not null default '{}'::text[],
    purchase_platform text not null default '',
    attribute text not null default '',
    status_since text not null default '',
    remark text not null default '',
    list_id text not null default '',
    list_title text not null default '',
    created_at timestamptz not null default now()
  ) $ddl$;

  execute $ddl$ create table if not exists budgets (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    ledger_id uuid not null references ledgers(id) on delete cascade,
    category text not null default '',
    sub text not null default '',
    amount numeric not null default 0,
    month text not null default '',
    note text not null default '',
    created_at timestamptz not null default now()
  ) $ddl$;

  execute $ddl$ create table if not exists templates (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    ledger_id uuid not null references ledgers(id) on delete cascade,
    category text not null default '',
    sub text not null default '',
    label text not null default '',
    section text not null default '',
    emoji text not null default '',
    created_at timestamptz not null default now()
  ) $ddl$;

  -- 周期性待办账单（与 records 分开存储；确认已付时才写入 records）
  execute $ddl$ create table if not exists bills (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    name text not null default '',
    cat text not null default '',
    sub text not null default '',
    btype text not null default '',
    custom_type text not null default '',
    cycle text not null default 'monthly',
    cycle_months integer not null default 1,
    due_day integer not null default 1,
    due_month integer not null default 1,
    remind_time text not null default '09:00',
    start_date text not null default '',
    end_mode text not null default 'never',
    end_date text not null default '',
    preset_amount numeric,
    paused boolean not null default false,
    paid_period text not null default '',
    paid_amount numeric,
    paid_record_id uuid,
    paid_at timestamptz,
    payment_method text not null default 'manual',
    paid_by text not null default '',
    note text not null default '',
    created_at timestamptz not null default now()
  ) $ddl$;

  -- 顶部横幅配置（每用户一行，banner 图 + 位置）
  execute $ddl$ create table if not exists banners (
    user_id uuid primary key references auth.users(id) on delete cascade,
    img text not null default '',
    pos_x double precision not null default 50,
    pos_y double precision not null default 30,
    updated_at timestamptz not null default now()
  ) $ddl$;

  -- 旅行账本整册状态（每用户一行 JSON，跨设备同步）
  execute $ddl$ create table if not exists travel_state (
    user_id uuid primary key references auth.users(id) on delete cascade,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
  ) $ddl$;

  -- 账户余额快照（每个账户一行，balances 存各期间期末余额 {"2026-H1": 12345}）
  execute $ddl$ create table if not exists account_snapshots (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    name text not null default '',
    type text not null default '储蓄卡',
    balances jsonb not null default '{}'::jsonb,
    meta jsonb not null default '{}'::jsonb,
    sort integer not null default 0,
    created_at timestamptz not null default now()
  ) $ddl$;

  -- 账户盘点：每期备注 / 盘点日期（meta = {"2026-H2":{"note":"","checked_at":"2026-12-04"}}）
  execute $ddl$ alter table account_snapshots add column if not exists meta jsonb not null default '{}'::jsonb $ddl$;

  -- 统计复盘白板（每个期间一条：HTML 正文 + 满意/不满意支出快照）
  execute $ddl$ create table if not exists stats_reviews (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    period_type text not null default 'month',
    period text not null default '',
    content text not null default '',
    highlights jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
  ) $ddl$;
  execute $ddl$ create unique index if not exists stats_reviews_user_period_uidx on stats_reviews(user_id, period_type, period) $ddl$;

  -- 账单标签列（多选标签，文本数组）
  execute $ddl$ alter table records add column if not exists tags text[] not null default '{}'::text[] $ddl$;

  -- 好物使用状态（使用中/闲置中/未使用/已弃用，存中文 label）
  execute $ddl$ alter table records add column if not exists status text not null default '' $ddl$;

  -- 好物多图（images 优先，兼容老数据单图 image 列）
  execute $ddl$ alter table records add column if not exists images text[] not null default '{}'::text[] $ddl$;

  -- 好物购买平台 / 属性 / 状态起始日（status_since 同时承载已弃用/已磬用的定格快照：弃用日|天数|每日成本）
  execute $ddl$ alter table records add column if not exists purchase_platform text not null default '' $ddl$;
  execute $ddl$ alter table records add column if not exists attribute text not null default '' $ddl$;
  execute $ddl$ alter table records add column if not exists status_since text not null default '' $ddl$;

  -- 编辑弹窗「备注」多行文本框（与 note/描述 分开）
  execute $ddl$ alter table records add column if not exists remark text not null default '' $ddl$;

  -- 清单批量记账的分组标识（同一张清单共用一个 list_id 与标题）
  execute $ddl$ alter table records add column if not exists list_id text not null default '' $ddl$;
  execute $ddl$ alter table records add column if not exists list_title text not null default '' $ddl$;

  -- 老表补列（create table if not exists 不会给已存在的表加列，这里逐列补齐，幂等）
  execute $ddl$ alter table ledgers    add column if not exists kind     text         not null default '' $ddl$;
  execute $ddl$ alter table ledgers    add column if not exists icon     text         not null default '' $ddl$;
  execute $ddl$ alter table ledgers    add column if not exists color    text         not null default '' $ddl$;
  execute $ddl$ alter table ledgers    add column if not exists sort     integer      not null default 0 $ddl$;
  execute $ddl$ alter table ledgers    add column if not exists archived boolean     not null default false $ddl$;
  execute $ddl$ alter table categories add column if not exists icon     text         not null default '' $ddl$;
  execute $ddl$ alter table categories add column if not exists sort     integer      not null default 0 $ddl$;
  execute $ddl$ alter table templates  add column if not exists label    text         not null default '' $ddl$;
  execute $ddl$ alter table templates  add column if not exists section  text         not null default '' $ddl$;
  execute $ddl$ alter table templates  add column if not exists emoji    text         not null default '' $ddl$;
  execute $ddl$ alter table budgets    add column if not exists month    text         not null default '' $ddl$;
  execute $ddl$ alter table budgets    add column if not exists note     text         not null default '' $ddl$;
  execute $ddl$ alter table bills      add column if not exists cat      text         not null default '' $ddl$;
  execute $ddl$ alter table bills      add column if not exists sub      text         not null default '' $ddl$;
  execute $ddl$ alter table bills      add column if not exists payment_method text  not null default 'manual' $ddl$;
  execute $ddl$ alter table bills      add column if not exists paid_by  text         not null default '' $ddl$;

  -- 行级安全：每个用户只能读写自己的数据
  execute $ddl$ alter table ledgers    enable row level security $ddl$;
  execute $ddl$ alter table categories enable row level security $ddl$;
  execute $ddl$ alter table records    enable row level security $ddl$;
  execute $ddl$ alter table budgets    enable row level security $ddl$;
  execute $ddl$ alter table templates  enable row level security $ddl$;
  execute $ddl$ alter table banners    enable row level security $ddl$;
  execute $ddl$ alter table bills      enable row level security $ddl$;
  execute $ddl$ alter table travel_state enable row level security $ddl$;
  execute $ddl$ alter table account_snapshots enable row level security $ddl$;
  execute $ddl$ alter table stats_reviews enable row level security $ddl$;

  execute $ddl$ drop policy if exists "own ledgers" on ledgers $ddl$;
  execute $ddl$ create policy "own ledgers" on ledgers for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own categories" on categories $ddl$;
  execute $ddl$ create policy "own categories" on categories for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own records" on records $ddl$;
  execute $ddl$ create policy "own records" on records for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own budgets" on budgets $ddl$;
  execute $ddl$ create policy "own budgets" on budgets for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own templates" on templates $ddl$;
  execute $ddl$ create policy "own templates" on templates for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own banners" on banners $ddl$;
  execute $ddl$ create policy "own banners" on banners for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own bills" on bills $ddl$;
  execute $ddl$ create policy "own bills" on bills for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own travel_state" on travel_state $ddl$;
  execute $ddl$ create policy "own travel_state" on travel_state for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own account_snapshots" on account_snapshots $ddl$;
  execute $ddl$ create policy "own account_snapshots" on account_snapshots for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  execute $ddl$ drop policy if exists "own stats_reviews" on stats_reviews $ddl$;
  execute $ddl$ create policy "own stats_reviews" on stats_reviews for all
    using (auth.uid() = user_id) with check (auth.uid() = user_id) $ddl$;

  return 'done：10 张表已创建（含 banners、bills、travel_state、account_snapshots、stats_reviews），records.tags 列与 templates/ledgers 等全部所需列已补齐，RLS 已启用。可到 Database > Replication 开启实时同步。';
end
$fn$;`;

window.addEventListener('DOMContentLoaded', async () => {
  if (!window.supabase) {
    // vendor 未加载（极端情况）：从 CDN 兜底加载 supabase-js
    try {
      await new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.118.0';
        s.crossOrigin = 'anonymous';
        s.onload = res;
        s.onerror = rej;
        document.head.appendChild(s);
      });
    } catch (e) { /* 兜底失败，App.init 会继续处理连接异常 */ }
  }
  App.init();
});
