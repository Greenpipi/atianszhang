/* ============ 周期性待办账单：渲染 / 交互 ============
 * 依赖 app.js 的 App（弹窗、toast、日历、自定义下拉）与 data.js 的纯计算。
 * 数据存独立 bills 表；仅「已入账」时写入 records 并回填 paid_record_id。
 * 本文件在 app.js 之后以 defer 加载，用 Object.assign 挂到 App 上。
 */
(function () {
  'use strict';

  const state = () => App.state;
  const billList = () => (App.state.bills || []);
  const amountText = b => (Number(b.preset_amount) ? billAmountText(b.preset_amount, billIsIncome(b)) : '<span class="bill-amt-none">未设金额</span>');

  Object.assign(App, {

    /* ---------- 页面渲染 ---------- */
    /* 整页渲染：只在路由进入 / 数据变化后调用（头部、统计卡、内容区一起出） */
    renderBills() {
      const el = document.getElementById('view-bills');
      if (!el) return;
      const today = todayStr();
      const bills = billList().slice();
      const tab = this.state.billsTab || 'due';
      const rows = bills.map(b => ({ b, st: billStatus(b, today) }));

      const dueRows = rows.filter(r => r.st.state === 'overdue' || billDueThisMonth(r.b, today));
      const overdueRows = rows.filter(r => r.st.state === 'overdue');
      const dueExpense = dueRows.filter(r => !billIsIncome(r.b)).reduce((s, r) => s + (Number(r.b.preset_amount) || 0), 0);
      const dueIncome = dueRows.filter(r => billIsIncome(r.b)).reduce((s, r) => s + (Number(r.b.preset_amount) || 0), 0);
      const activeCount = rows.filter(r => !r.st.paused && !r.st.ended).length;
      const year = String(new Date().getFullYear());
      const yearRows = billYearOverview(bills, year);
      const yearExpense = yearRows.filter(x => x.kind !== 'income').reduce((s, x) => s + x.amount, 0);
      const yearIncome = yearRows.filter(x => x.kind === 'income').reduce((s, x) => s + x.amount, 0);
      const missing = Store.mode === 'supabase' && Store.billsMissing;

      el.innerHTML = this.pageHeadHTML('bills') + `
        <div class="bills-head">
          <div class="scope-seg" id="bills-tabs">
            <button type="button" data-tab="due" class="${tab === 'due' ? 'on' : ''}">本月待办</button>
            <button type="button" data-tab="all" class="${tab === 'all' ? 'on' : ''}">全部待办</button>
            <button type="button" data-tab="overview" class="${tab === 'overview' ? 'on' : ''}">今年总览</button>
          </div>
          <button class="btn btn-primary" id="bill-add" ${missing ? 'disabled' : ''}>＋ 添加待办账单</button>
        </div>
        ${missing ? '<div class="bills-notice">云端尚未创建待办账单数据表。请到「设置 → 云端同步」重新执行建表 SQL（已新增 bills 表）后刷新；账册功能不受影响。</div>' : ''}
        <div class="grid grid-4" style="margin-bottom:18px">
          <div class="stat-card"><div class="stat-label">本月待付（支出）</div><div class="stat-value expense">${fmtMoney(dueExpense)}</div><div class="stat-foot">${dueRows.filter(r => !billIsIncome(r.b)).length} 笔待处理</div></div>
          <div class="stat-card"><div class="stat-label">本月待收（收入）</div><div class="stat-value income">${billAmountText(dueIncome, true)}</div><div class="stat-foot">${dueRows.filter(r => billIsIncome(r.b)).length} 笔待入账</div></div>
          <div class="stat-card"><div class="stat-label">逾期未处理</div><div class="stat-value" style="color:${overdueRows.length ? 'var(--danger)' : 'var(--text)'}">${overdueRows.length}</div><div class="stat-foot">${overdueRows.length ? '请尽快确认入账' : '暂无逾期'}</div></div>
          <div class="stat-card"><div class="stat-label">${year} 年固定支出预计</div><div class="stat-value">${fmtMoney(yearExpense)}</div><div class="stat-foot">收入 ${billAmountText(yearIncome, true)} · 启用 ${activeCount} 条</div></div>
        </div>
        <div id="bills-body"></div>`;

      el.querySelectorAll('#bills-tabs [data-tab]').forEach(btn => {
        // 切 Tab：只更新选中态 + 内容区，头部/统计卡原地不动（避免整页重排与跳动）
        btn.onclick = () => this.setBillsTab(btn.dataset.tab);
      });
      const add = el.querySelector('#bill-add');
      if (add) add.onclick = () => this.openBillModal();
      this.renderBillsBody();
      if (this.updateBillsBadge) this.updateBillsBadge();
    },

    /* 只重绘内容区：#bills-body 里的卡片 / 总览表 / 空态 */
    renderBillsBody() {
      const el = document.getElementById('view-bills');
      const body = el && el.querySelector('#bills-body');
      if (!body) return;
      const today = todayStr();
      const tab = this.state.billsTab || 'due';
      const rows = billList().map(b => ({ b, st: billStatus(b, today) }));
      const dueRows = rows.filter(r => r.st.state === 'overdue' || billDueThisMonth(r.b, today));
      const rank = st => st.state === 'overdue' ? 0 : (st.state === 'pending' || st.state === 'auto') ? 1 : st.state === 'upcoming' ? 2 : st.state === 'paid' ? 3 : st.state === 'paused' ? 4 : 5;
      const listRows = (tab === 'due' ? dueRows : rows.slice()).sort((a, b) => {
        const dr = rank(a.st) - rank(b.st);
        if (dr) return dr;
        const da = a.st.dueDate || a.st.nextDate || '9999-12-31';
        const db = b.st.dueDate || b.st.nextDate || '9999-12-31';
        return da < db ? -1 : da > db ? 1 : 0;
      });

      if (tab === 'overview') {
        const year = String(new Date().getFullYear());
        const yearRows = billYearOverview(billList(), year);
        body.innerHTML = this.billOverviewHTML(yearRows, year);
      } else if (listRows.length) {
        body.innerHTML = '<div class="bill-list">' + listRows.map(r => this.billCardHTML(r.b, r.st)).join('') + '</div>';
      } else {
        body.innerHTML = `<div class="card"><div class="empty"><p>${tab === 'due' ? '本月没有待办账单，轻松一下 🎉' : '还没有待办账单，点右上角「添加待办账单」创建第一条'}</p></div></div>`;
      }
      this.bindBillActions(body);
      this.enhanceSelects(body);
    },

    /* Tab 切换入口 */
    setBillsTab(tab) {
      if (!tab) return;
      this.state.billsTab = tab;
      const el = document.getElementById('view-bills');
      if (!el) return;
      el.querySelectorAll('#bills-tabs [data-tab]').forEach(b => {
        if (b.dataset.tab === tab) b.classList.add('on'); else b.classList.remove('on');
      });
      this.renderBillsBody();
    },

    /* 账单卡片交互：待办页与出租屋「固定费用」共用同一套绑定 */
    bindBillActions(scope) {
      if (!scope) return;
      scope.querySelectorAll('[data-bill-act]').forEach(node => {
        const id = node.dataset.bid, act = node.dataset.billAct;
        node.onclick = () => {
          const row = node.closest('.bill-row');
          const inActs = !!node.closest('.bill-swipe-acts');
          // 刚滑完手（同一次手势产生的 click）直接忽略，避免误触
          if (!inActs && row && row.dataset.justSwiped === '1') return;
          // 行已滑开时，点卡片其它区域只做收回（操作按钮除外）
          if (row && row.dataset.open === '1' && !inActs) { this.closeBillSwipe(row); return; }
          if (act === 'pay') {
            const card = row || node.closest('.bill-card');
            const inp = card && card.querySelector('[data-bill-amt]');
            const bill = billList().find(x => x.id === id);
            const v = inp ? Number(inp.value) : NaN;
            if (inp && !billAmountOK(bill, v)) {
              this.toast(billIsIncome(bill) ? '先填本期收入金额（可为负数）' : '先填本期金额', 'err');
              inp.focus();
              return;
            }
            this.payBill(id, null, inp && billAmountOK(bill, v) ? v : null);
          }
          else if (act === 'edit') this.openBillModal(id);
          else if (act === 'pause') this.toggleBillPause(id);
          else if (act === 'del') this.deleteBill(id);
          else if (act === 'fix') this.correctBillAmount(id);
          else if (act === 'detail') this.openBillDetail(id);
          else if (act === 'new') {
            const nm = node.dataset.billName || '';
            this.openBillModal(null, { cat: RENTAL_CAT, name: nm, sub: nm, btype: nm });
          }
        };
      });
      // 金额框：回车等于点「已入账」，Esc 退出输入
      scope.querySelectorAll('[data-bill-amt]').forEach(inp => {
        inp.onclick = e => e.stopPropagation();
        inp.onkeydown = e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            const card = inp.closest('.bill-card');
            const payBtn = card && card.querySelector('[data-bill-act="pay"]');
            if (payBtn) payBtn.click();
            else this.toast('本期还没有应期', 'err');
          } else if (e.key === 'Escape') inp.blur();
        };
      });
      this.initBillSwipe(scope);
    },

    /* ---------- 移动端左滑操作区（≤760px 生效，PC 端按钮保持原样） ---------- */
    billSwipeEnabled() {
      return !!(window.matchMedia && window.matchMedia('(max-width:760px)').matches);
    },

    closeBillSwipe(row) {
      if (!row) return;
      const card = row.querySelector('.bill-card');
      const acts = row.querySelector('.bill-swipe-acts');
      row.dataset.open = '0';
      row.classList.remove('dragging');
      if (card) { card.style.transition = ''; card.style.transform = ''; }
      if (acts) acts.style.pointerEvents = 'none';
    },

    initBillSwipe(scope) {
      if (!this.billSwipeEnabled()) return;
      (scope || document).querySelectorAll('.bill-row:not([data-swipe])').forEach(row => this.bindBillSwipe(row));
      if (this._billSwipeDocBound) return;
      this._billSwipeDocBound = true;
      document.addEventListener('touchstart', e => {
        document.querySelectorAll('.bill-row[data-open="1"]').forEach(r => {
          if (!r.contains(e.target)) this.closeBillSwipe(r);
        });
      }, { passive: true });
      document.addEventListener('scroll', () => {
        document.querySelectorAll('.bill-row[data-open="1"]').forEach(r => this.closeBillSwipe(r));
      }, { passive: true, capture: true });
    },

    bindBillSwipe(row) {
      const card = row.querySelector('.bill-card');
      const acts = row.querySelector('.bill-swipe-acts');
      if (!card || !acts) return;
      row.dataset.swipe = '1';
      acts.style.pointerEvents = 'none';
      // 平移量取自 CSS 变量（.bill-row{--acts-w}），保证与操作区实际宽度分毫不差
      const panelW = () => {
        const v = parseFloat(getComputedStyle(row).getPropertyValue('--acts-w'));
        return Number.isFinite(v) && v > 0 ? v : (acts.offsetWidth || 0);
      };

      let startX = 0, startY = 0, startT = 0, base = 0, cur = 0;
      let dragging = false, axis = null;

      const place = (x, animate) => {
        card.style.transition = animate ? '' : 'none';
        card.style.transform = x ? 'translate3d(' + x + 'px,0,0)' : '';
      };
      const settle = open => {
        const w = panelW();
        row.classList.remove('dragging');
        row.dataset.open = open ? '1' : '0';
        card.style.transition = '';
        card.style.transform = open && w ? 'translate3d(' + (-w) + 'px,0,0)' : '';
        acts.style.pointerEvents = open ? 'auto' : 'none';
        if (open) {
          document.querySelectorAll('.bill-row[data-open="1"]').forEach(r => { if (r !== row) this.closeBillSwipe(r); });
        }
      };

      card.addEventListener('touchstart', e => {
        if (e.touches.length > 1) return;
        const t = e.touches[0];
        startX = t.clientX; startY = t.clientY; startT = Date.now();
        base = row.dataset.open === '1' ? -panelW() : 0;
        cur = base; dragging = false; axis = null;
        card.style.transition = 'none';
      }, { passive: true });

      card.addEventListener('touchmove', e => {
        if (e.touches.length > 1) return;
        const t = e.touches[0];
        const dx = t.clientX - startX;
        const dy = t.clientY - startY;
        if (axis === null) {
          if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
          axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
          if (axis === 'y') { place(base, true); return; }   // 竖向手势：交给页面滚动
          dragging = true;
          row.classList.add('dragging');
        }
        if (axis !== 'x') return;
        if (e.cancelable) e.preventDefault();
        const w = panelW();
        let x = base + dx;
        if (x > 0) x = x / 4;                       // 右滑阻尼，不会把卡片拖出屏外
        else if (x < -w) x = -w + (x + w) / 4;      // 过度左滑阻尼
        cur = x;
        place(x, false);
      }, { passive: false });

      const finish = () => {
        if (!dragging) { place(base, true); return; }
        dragging = false;
        const w = panelW();
        const fast = Date.now() - startT < 220 && Math.abs(cur - base) > 24;
        const open = cur < -w * 0.34 || (fast && cur < base - 24) || (base < 0 && !(fast && cur > base + 24));
        settle(open);
        row.dataset.justSwiped = '1';
        setTimeout(() => { delete row.dataset.justSwiped; }, 260);
      };
      card.addEventListener('touchend', finish);
      card.addEventListener('touchcancel', finish);

      // 已滑出时，点卡片任意位置（操作按钮除外）即收回
      row.addEventListener('click', e => {
        if (row.dataset.open !== '1') return;
        if (e.target.closest('.bill-swipe-acts')) return;   // 让按钮自身处理
        if (row.dataset.justSwiped === '1') return;
        this.closeBillSwipe(row);
      });
    },

    billCardHTML(b, st) {
      const meta = st.meta;
      const amt = Number(b.preset_amount);
      const income = billIsIncome(b);
      const isAuto = billIsAuto(b);
      const autoOk = billAutoReady(b);
      const degraded = isAuto && !autoOk;   // 自动付缺预设金额 → 降级走手动确认
      let dueLine = '';
      if (st.paused) {
        dueLine = billDueText(b) + ' · 已暂停';
      } else if (st.ended) {
        dueLine = billDueText(b) + ' · 已结束';
      } else if (st.state === 'paid') {
        const how = b.paid_by === 'auto' ? '本期已自动入账' : '本期已入账';
        dueLine = how + (Number(b.paid_amount) ? ' ' + billAmountText(b.paid_amount, income) : '') + (st.dueDate ? ' · ' + billDateText(st.dueDate) : '') + (st.nextDate ? ' · 下次 ' + billDateText(st.nextDate) : '');
      } else if (st.dueDate) {
        const d = st.daysSince;
        if (autoOk && st.state === 'auto') {
          // 自动付：到期即自动入账，这里只是「等定时任务/补算执行」的过渡文案
          const over = d != null && d > 0 ? d : 0;
          dueLine = billDateText(st.dueDate) + ' 到期 · 将自动' + (income ? '入账' : '扣款并入账') + (over > 0 ? '（已过 ' + over + ' 天，等待入账）' : '');
        } else if (d != null && d > 0) {
          dueLine = '应于 ' + billDateText(st.dueDate) + (income ? ' 入账' : ' 支付') + (d > 3 ? ' · 已逾期 ' + d + ' 天' : '');
        } else if (d === 0) {
          dueLine = '今天到期 · 请确认是否已' + (income ? '入账' : '付');
        } else if (st.daysTo != null) {
          // 剩余 ≤3 天时倒计时标红，提醒尽快处理
          const urgent = st.daysTo <= 3;
          dueLine = billDateText(st.dueDate) + ' 到期<span class="bill-countdown' + (urgent ? ' red' : '') + '">（' + st.daysTo + ' 天后）</span>' + (autoOk ? (income ? ' · 自动入账' : ' · 自动扣款') : '');
        } else dueLine = billDateText(st.dueDate) + ' 到期';
      }
      // 自动付但没有预设金额：明确告知已降级，避免以为会自动扣款
      if (degraded && !st.paused && !st.ended) dueLine += ' · <span class="bill-warn">未设预设金额，已降级为手动</span>';
      const canPay = !st.paused && !st.ended && !st.paid && !!st.dueDate && !autoOk;
      const canFix = st.state === 'paid' && !!b.paid_record_id;
      /* 金额区：未入账的账单直接给输入框 —— 没预设金额的账单（水费电费等每期不同）
         就在这里填本期实际金额，回车或点「已入账」即入账，不再弹窗追问。
         收入待办允许负数（冲减 / 退薪），所以不加 min 限制。 */
      const editable = !st.paused && !st.ended && !st.paid && !autoOk;
      let amountHTML;
      if (editable) {
        amountHTML = `<div class="bill-amount${income ? ' income' : ''}">
          <input class="bill-amt-input${income ? ' income' : ''}" type="${income ? 'text' : 'number'}"${income ? '' : ' inputmode="decimal" min="0"'} step="0.01"
                 value="${amt ? amt : ''}" placeholder="${income ? '可填负数' : '填写金额'}" data-bill-amt="${b.id}" aria-label="本期${income ? '收入' : '支出'}金额">${amt ? '<span class="sub">预设金额</span>' : ''}
        </div>`;
      } else if (st.paid) {
        const paidAmt = Number(b.paid_amount) || amt;
        amountHTML = `<div class="bill-amount${income ? ' income' : ''}">${paidAmt ? billAmountText(paidAmt, income) : '—'}<span class="sub">${b.paid_by === 'auto' ? '已自动入账' : '本期已入账'}</span></div>`;
      } else {
        amountHTML = `<div class="bill-amount${income ? ' income' : ''}">${amountText(b)}${amt ? `<span class="sub">${autoOk ? '预设金额 · 自动入账' : '预设金额'}</span>` : ''}</div>`;
      }
      // 移动端左滑操作区：已入账（仅手动付且本期可付）/ 编辑 / 删除
      // 自动扣款（有预设金额 + 自动付）不出现「已入账」，与 PC 端按钮的显示条件保持一致
      const swipeActs = [
        canPay ? `<button type="button" class="bill-act act-pay" data-bill-act="pay" data-bid="${b.id}">已入账</button>` : '',
        `<button type="button" class="bill-act act-edit" data-bill-act="edit" data-bid="${b.id}">编辑</button>`,
        `<button type="button" class="bill-act act-del" data-bill-act="del" data-bid="${b.id}">删除</button>`
      ].join('');
      return `
      <div class="bill-row ${st.cls}${income ? ' bill-row-income' : ''}" data-bill-row="${b.id}" data-open="0">
        <div class="bill-swipe-acts" aria-hidden="true">${swipeActs}</div>
        <div class="bill-card ${st.cls}${income ? ' bill-income' : ''}">
          <div class="bill-ico" style="background:${meta.color}1F;color:${meta.color}">${meta.emoji}</div>
          <div class="bill-main" data-bill-act="detail" data-bid="${b.id}" title="查看账单详情">
            <div class="bill-name">${esc(b.name || st.displayName)}
              <span class="badge ${income ? 'badge-income' : 'badge-expense'}">${income ? '收入' : '支出'}</span>
              <span class="badge badge-${st.cls}">${esc(st.label)}</span>
              ${isAuto ? '<span class="badge badge-auto">自动</span>' : ''}
              ${st.state === 'paid' && b.paid_record_id ? '<span class="badge badge-green">已记入账册</span>' : ''}
              ${b.paused ? '<span class="badge badge-gray">已暂停</span>' : ''}
            </div>
            <div class="bill-meta">${esc(billDueText(b))}</div>
            <div class="bill-meta">${dueLine}</div>
          </div>
          ${amountHTML}
          <div class="bill-acts">
            ${canPay ? '<button class="btn btn-primary btn-sm' + (income ? ' btn-income' : '') + '" data-bill-act="pay" data-bid="' + b.id + '">已入账</button>' : ''}
            ${canFix ? '<button class="btn btn-ghost btn-sm" data-bill-act="fix" data-bid="' + b.id + '">修正金额</button>' : ''}
            <button class="btn btn-ghost btn-sm" data-bill-act="edit" data-bid="${b.id}">编辑</button>
            <button class="btn btn-ghost btn-sm" data-bill-act="pause" data-bid="${b.id}">${b.paused ? '启用' : '暂停'}</button>
            <button class="btn btn-danger btn-sm" data-bill-act="del" data-bid="${b.id}">删除</button>
          </div>
        </div>
      </div>`;
    },

    billOverviewHTML(yearRows, year) {
      const totalExpense = yearRows.filter(x => x.kind !== 'income').reduce((s, x) => s + x.amount, 0);
      const totalIncome = yearRows.filter(x => x.kind === 'income').reduce((s, x) => s + x.amount, 0);
      const rows = yearRows.map(r => {
        const income = r.kind === 'income';
        return `
        <tr>
          <td>${esc(r.name)} <span class="badge ${income ? 'badge-income' : 'badge-expense'}">${income ? '收入' : '支出'}</span></td>
          <td class="num">${r.count}</td>
          <td class="num">${r.hasAmount ? fmtMoney(r.amount / r.count, { plain: true }) : '<span style="color:var(--muted)">未设</span>'}</td>
          <td class="num"><b class="${income ? 'amount-income' : ''}">${r.hasAmount ? billAmountText(r.amount, income) : '—'}</b></td>
        </tr>`;
      }).join('');
      return `
      <div class="card">
        <div class="card-head">
          <div><div class="card-title">${year} 年固定收支总览</div><div class="card-sub">按账单类型统计全年预计金额（不含已暂停/已结束）</div></div>
          <span class="badge badge-purple">支出 ${fmtMoney(totalExpense)} · 收入 ${billAmountText(totalIncome, true)}</span>
        </div>
        <div style="overflow-x:auto">
          <table class="tbl">
            <thead><tr><th>账单类型</th><th class="num">全年期数</th><th class="num">单期金额</th><th class="num">全年预计</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:30px">今年还没有可统计的待办账单</td></tr>'}</tbody>
          </table>
        </div>
      </div>`;
    },

    /* ---------- 新增 / 编辑 ---------- */
    /* preset：新建时的默认值（出租屋页传 { cat: '出租屋' } 直接归到出租屋大类） */
    openBillModal(billId, preset) {
      if (Store.mode === 'supabase' && Store.billsMissing) {
        this.toast('请先在「设置」执行最新建表 SQL（新增 bills 表）');
        return;
      }
      const b = billId ? billList().find(x => x.id === billId) : null;
      const d = b || Object.assign({
        name: '', cat: '', sub: '', kind: 'expense', cycle: 'monthly', cycle_months: 1,
        due_day: 15, due_month: new Date().getMonth() + 1,
        start_date: todayStr(), end_mode: 'never', end_date: '', preset_amount: null, note: '',
        payment_method: 'manual'
      }, preset || {});
      const payMethod = billPayMethod(d);
      const isYearly = d.cycle === 'yearly';
      const isCustomCycle = d.cycle === 'custom';
      // 大类 / 小类：合并所有账本的分类，保证切到「收入待办」一定能看到 综合收入 / 工资 等收入分类
      let curKind = billKind(d);
      const catsOfKind = k => this.billCatPool(k);
      const firstCatOf = k => {
        const pool = catsOfKind(k);
        if (k === 'income') return ((pool.find(c => c.kind === 'income') || pool[0] || {}).name || '');
        return pool.some(c => c.name === '固定支出') ? '固定支出' : ((pool[0] || {}).name || '');
      };
      const pool0 = catsOfKind(curKind);
      const defCat = (d.cat && pool0.some(c => c.name === d.cat)) ? d.cat : firstCatOf(curKind);
      const catOpts = pool0.length
        ? pool0.map(c => `<option value="${esc(c.name)}" ${defCat === c.name ? 'selected' : ''}>${esc(c.name)}</option>`).join('')
        : '<option value="">（暂无收入分类）</option>';
      const subsOf = (name, k) => {
        const c = catsOfKind(k).find(x => x.name === name);
        const list = ((c && c.subs) || []).slice();
        // 合并 10 种预设类型，保证还没建过小类时也能直接选到房贷 / 水电燃气等（仅支出）
        if (k !== 'income') BILL_TYPES.forEach(t => { if (!list.includes(t.name)) list.push(t.name); });
        return list;
      };
      const incomePoolEmpty = catsOfKind('income').length === 0;
      const firstSubs = subsOf(defCat, curKind);
      const defSub = firstSubs.includes(d.sub) ? d.sub
        : (firstSubs.includes(d.btype) ? d.btype : (firstSubs[0] || ''));
      const subOpts = firstSubs.map(s => `<option value="${esc(s)}" ${defSub === s ? 'selected' : ''}>${esc(s)}</option>`).join('');
      const cycleOpts = BILL_CYCLES.map(c => `<option value="${c.key}" ${d.cycle === c.key ? 'selected' : ''}>${c.label}</option>`).join('');

      const mask = this.openModal(`
        <div class="modal-title">${b ? '编辑待办账单' : '添加待办账单'}<button class="icon-btn" style="display:flex" data-close>✕</button></div>
        <div class="modal-body">
          <div class="field"><label>账单名称</label><input id="bm-name" type="text" maxlength="40" placeholder="如：招商银行房贷 / 每月工资" value="${esc(d.name)}"></div>
          <div class="field">
            <label>账单类型</label>
            <div class="scope-seg bill-kind-seg" id="bm-kind">
              <button type="button" data-kind="expense" class="${curKind === 'expense' ? 'on' : ''}">支出待办</button>
              <button type="button" data-kind="income" class="${curKind === 'income' ? 'on' : ''}">收入待办</button>
            </div>
            <p class="bill-form-tip bill-warn" id="bm-kind-tip" ${curKind === 'income' && incomePoolEmpty ? '' : 'hidden'}>当前没有「收入」类分类，请先到「设置 → 分类」新增收入大类（如综合收入），再回来创建收入待办。</p>
          </div>
          <div class="field-row">
            <div class="field"><label>大类</label><select id="bm-cat">${catOpts}</select></div>
            <div class="field"><label>小类</label><select id="bm-sub">${subOpts}</select></div>
          </div>
          <div class="field">
            <label>付款方式</label>
            <div class="pay-method" id="bm-paymethod">
              ${BILL_PAY_METHODS.map(m => `<label class="pm-opt${payMethod === m.key ? ' on' : ''}">
                <input type="radio" name="bm-pm" value="${m.key}" ${payMethod === m.key ? 'checked' : ''}>
                <span class="pm-label">${m.label}</span>
                <span class="pm-hint">${m.hint}</span>
              </label>`).join('')}
            </div>
            <p class="bill-form-tip pm-tip" id="bm-pm-tip" ${payMethod === 'auto' ? '' : 'hidden'}>自动付账单需设置预设金额，到期将自动确认并入账。</p>
          </div>
          <div class="field-row">
            <div class="field"><label>周期</label><select id="bm-cycle">${cycleOpts}</select></div>
            <div class="field" id="bm-duemonth-field" ${isYearly ? '' : 'hidden'}><label>每年几月</label><select id="bm-duemonth">${Array.from({ length: 12 }, (_, i) => i + 1).map(m => `<option value="${m}" ${Number(d.due_month) === m ? 'selected' : ''}>${m} 月</option>`).join('')}</select></div>
            <div class="field" id="bm-cycmonths-field" ${isCustomCycle ? '' : 'hidden'}><label>每隔（月）</label><input id="bm-cycmonths" type="number" min="1" max="60" step="1" value="${Math.max(1, Number(d.cycle_months) || 1)}"></div>
            <div class="field"><label>到期日（几号）</label><input id="bm-dueday" type="number" min="1" max="31" step="1" value="${Math.max(1, Number(d.due_day) || 1)}"></div>
          </div>
          <div class="field-row">
            <div class="field"><label>开始日期</label><input id="bm-start" type="text" class="cal-input" readonly value="${esc(d.start_date || todayStr())}" data-date="${esc(d.start_date || todayStr())}" placeholder="选择日期"></div>
            <div class="field"><label>结束日期</label><select id="bm-endmode"><option value="never" ${d.end_mode !== 'date' ? 'selected' : ''}>永不结束</option><option value="date" ${d.end_mode === 'date' ? 'selected' : ''}>指定日期</option></select></div>
            <div class="field" id="bm-end-field" ${d.end_mode === 'date' ? '' : 'hidden'}><label>结束于</label><input id="bm-end" type="text" class="cal-input" readonly value="${esc(d.end_date || '')}" data-date="${esc(d.end_date || '')}" placeholder="选择日期"></div>
          </div>
          <div class="field-row">
            <div class="field"><label id="bm-amount-label">预设金额（元）<span id="bm-amt-opt" class="amt-opt">可选</span></label><input id="bm-amount" class="amt-input" type="${curKind === 'income' ? 'text' : 'number'}"${curKind === 'income' ? '' : ' min="0"'} step="0.01" placeholder="${curKind === 'income' ? '可填负数' : '0.00'}" value="${d.preset_amount != null ? Number(d.preset_amount) : ''}"></div>
          </div>
          <div class="field"><label>备注</label><textarea id="bm-note" rows="2" placeholder="选填">${esc(d.note || '')}</textarea></div>
          <p class="bill-form-tip" id="bm-preview"></p>
          <p class="bill-form-tip" id="bm-amount-tip">${curKind === 'income' ? '收入待办允许负数（填写负数表示冲减 / 退回，入账时按负收入记入账册）。' : ''}</p>
          <p class="bill-form-tip" id="bm-foot-tip">预设金额设置后每期沿用，直到你手动修改；手动入账时若没有预设金额，会提示填写实际金额${curKind === 'income' ? '（收入可填负数）' : ''}。</p>
        </div>
        <div class="modal-foot"><div class="modal-acts">
          ${b ? '<button class="btn btn-danger" id="bm-del" style="margin-right:auto">删除</button>' : ''}
          <button class="btn btn-ghost" data-close>取消</button>
          <button class="btn btn-primary" id="bm-save">保存</button>
        </div></div>
      `, false, 'edit-modal bill-modal', 'form-mask');

      // 滚动条：与「新增记账 / 编辑记录」一致——平时隐形，滚动时显示浅灰 2px 细线，停止后隐去
      const modalBody = mask.querySelector('.modal-body');
      if (modalBody) {
        let scrollTm = null;
        modalBody.addEventListener('scroll', () => {
          modalBody.classList.add('mscrolling');
          clearTimeout(scrollTm);
          scrollTm = setTimeout(() => modalBody.classList.remove('mscrolling'), 900);
        }, { passive: true });
      }

      const $ = id => document.getElementById(id);
      const catSel = $('bm-cat'), subSel = $('bm-sub'), cycleSel = $('bm-cycle'), endModeSel = $('bm-endmode');
      const cycField = $('bm-cycmonths-field'), dueMonthField = $('bm-duemonth-field'), endField = $('bm-end-field');
      const refresh = () => {
        cycField.hidden = cycleSel.value !== 'custom';
        dueMonthField.hidden = cycleSel.value !== 'yearly';
        endField.hidden = endModeSel.value !== 'date';
      };
      refresh();
      cycleSel.onchange = refresh;
      endModeSel.onchange = refresh;
      // 切大类时重建小类选项
      const fillSubs = () => {
        subSel.innerHTML = subsOf(catSel.value, curKind).map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
        this.enhanceSelects(subSel);
      };
      this.enhanceSelects(mask);

      // 支出 / 收入 切换：重建大类（收入只列收入类大类）、金额校验与提示
      const kindSync = () => {
        const pool = catsOfKind(curKind);
        catSel.innerHTML = pool.length
          ? pool.map(c => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('')
          : '<option value="">（暂无收入分类）</option>';
        fillSubs();
        this.enhanceSelects(catSel);
        const emptyTip = $('bm-kind-tip');
        if (emptyTip) emptyTip.hidden = !(curKind === 'income' && !pool.length);
        const amtEl = $('bm-amount');
        if (curKind === 'income') {
          amtEl.setAttribute('type', 'text');
          amtEl.removeAttribute('min');
        } else {
          amtEl.setAttribute('type', 'number');
          amtEl.setAttribute('min', '0');
        }
        amtEl.placeholder = curKind === 'income' ? '可填负数' : '0.00';
        const tip = $('bm-amount-tip');
        if (tip) tip.textContent = curKind === 'income'
          ? '收入待办允许负数（填写负数表示冲减 / 退回，入账时按负收入记入账册）。'
          : '';
        const foot = $('bm-foot-tip');
        if (foot) foot.textContent = '预设金额设置后每期沿用，直到你手动修改；手动入账时若没有预设金额，会提示填写实际金额' + (curKind === 'income' ? '（收入可填负数）' : '') + '。';
        mask.querySelectorAll('#bm-kind [data-kind]').forEach(btn => btn.classList.toggle('on', btn.dataset.kind === curKind));
        updatePreview();
      };
      mask.querySelectorAll('#bm-kind [data-kind]').forEach(btn => {
        btn.onclick = () => {
          if (btn.dataset.kind === curKind) return;
          curKind = btn.dataset.kind;
          kindSync();
        };
      });

      // 付款方式：选「自动付」时提示必须填预设金额，并同步金额标签
      const pmSync = () => {
        const checked = mask.querySelector('input[name="bm-pm"]:checked');
        const auto = !!checked && checked.value === 'auto';
        $('bm-pm-tip').hidden = !auto;
        const opt = $('bm-amt-opt');
        opt.textContent = auto ? '自动付必填' : '可选';
        opt.className = 'amt-opt' + (auto ? ' req' : '');
        mask.querySelectorAll('.pm-opt').forEach(o => {
          const inp = o.querySelector('input');
          if (inp) o.classList.toggle('on', !!inp.checked);
        });
      };
      mask.querySelectorAll('input[name="bm-pm"]').forEach(r => r.addEventListener('change', pmSync));
      pmSync();

      // 下一次到期预览（随输入即时更新）
      const previewEl = $('bm-preview');
      const updatePreview = () => {
        try {
          const tmp = {
            cycle: cycleSel.value,
            cycle_months: parseInt($('bm-cycmonths').value, 10) || 1,
            due_day: parseInt($('bm-dueday').value, 10) || 1,
            due_month: parseInt($('bm-duemonth').value, 10) || 1,
            start_date: $('bm-start').dataset.date || todayStr()
          };
          const next = billSchedule(tmp, todayStr()).next;
          previewEl.textContent = next ? '下一次到期：' + billDateText(next, true) : '下一次到期：—';
        } catch (e) { previewEl.textContent = ''; }
      };
      ['bm-cycmonths', 'bm-dueday', 'bm-duemonth', 'bm-start'].forEach(id => {
        const elx = $(id);
        if (elx) elx.addEventListener('change', updatePreview);
      });
      catSel.onchange = () => { fillSubs(); updatePreview(); };
      cycleSel.addEventListener('change', updatePreview);
      updatePreview();

      $('bm-start').onclick = () => this.openCalendar($('bm-start'));
      $('bm-end').onclick = () => this.openCalendar($('bm-end'));

      const delBtn = $('bm-del');
      if (delBtn) delBtn.onclick = () => { this.closeModal(); this.deleteBill(b.id); };

      $('bm-save').onclick = async () => {
        const name = $('bm-name').value.trim();
        if (!name) return this.toast('请填写账单名称', 'err');
        const cat = catSel.value || '';
        const sub = subSel.value || '';
        if (!cat || !sub) return this.toast('请选择大类和小类', 'err');
        if (curKind === 'income' && this.catKindOf(cat) !== 'income') {
          return this.toast('收入待办请选择收入类大类（如综合收入）', 'err');
        }
        const cycle = cycleSel.value;
        const cycleMonths = Math.max(1, Math.min(60, parseInt($('bm-cycmonths').value, 10) || 1));
        const dueDay = Math.max(1, Math.min(31, parseInt($('bm-dueday').value, 10) || 1));
        const dueMonth = Math.max(1, Math.min(12, parseInt($('bm-duemonth').value, 10) || 1));
        const startDate = $('bm-start').dataset.date || $('bm-start').value || todayStr();
        const endMode = endModeSel.value;
        const endDate = endMode === 'date' ? ($('bm-end').dataset.date || $('bm-end').value || '') : '';
        if (endMode === 'date' && !endDate) return this.toast('请选择结束日期', 'err');
        if (endMode === 'date' && endDate < startDate) return this.toast('结束日期不能早于开始日期', 'err');
        const amtRaw = $('bm-amount').value;
        // 支出金额不能为负；收入允许负数（冲减 / 退回）
        const preset = amtRaw === '' ? null
          : (curKind === 'income' ? (Number(amtRaw) || 0) : Math.max(0, Number(amtRaw) || 0));
        const pmChecked = mask.querySelector('input[name="bm-pm"]:checked');
        const paymentMethod = (pmChecked && pmChecked.value) === 'auto' ? 'auto' : 'manual';
        if (paymentMethod === 'auto' && !billAmountOK({ kind: curKind }, preset)) {
          this.toast('自动付账单需先填写预设金额', 'err');
          const amtEl = $('bm-amount');
          if (amtEl) { amtEl.focus(); amtEl.classList.add('invalid'); }
          return;
        }
        const note = $('bm-note').value.trim();
        const row = {
          name, cat, sub, btype: sub, // btype 继续写入，兼容旧版本客户端与年度统计
          kind: curKind,
          cycle, cycle_months: cycleMonths,
          due_day: dueDay, due_month: dueMonth,
          start_date: startDate, end_mode: endMode, end_date: endDate,
          preset_amount: preset, note, payment_method: paymentMethod
        };
        try {
          if (b) {
            await Store.update('bills', b.id, row);
            Object.assign(b, row);
            this.toast('待办账单已更新', 'ok');
          } else {
            const created = await Store.insert('bills', Object.assign({ paused: false, paid_period: '' }, row));
            if (created && created.id) {
              // 云端若还没有 kind 列，返回行会缺字段；本地补上，刷新后由分类自动推断
              created.kind = curKind;
              if (!billList().some(x => x.id === created.id)) this.state.bills.push(created);
            }
            this.toast('待办账单已创建', 'ok');
          }
          this.closeModal();
          this.refreshBillViews();
        } catch (e) {
          this.toast(e.message || '保存失败', 'err');
        }
      };
    },

    /* ---------- 暂停 / 启用 ---------- */
    async toggleBillPause(id) {
      const b = billList().find(x => x.id === id);
      if (!b) return;
      const next = !b.paused;
      try {
        await Store.update('bills', id, { paused: next });
        b.paused = next;
        this.toast(next ? '已暂停' : '已启用', 'ok');
        this.refreshBillViews();
      } catch (e) { this.toast(e.message || '操作失败', 'err'); }
    },

    /* ---------- 删除 ---------- */
    async deleteBill(id) {
      const b = billList().find(x => x.id === id);
      if (!b) return;
      const ok = await this.confirmDialog('删除待办账单', '确定删除「' + (b.name || '该账单') + '」吗？已记入账册的历史记录不会删除。');
      if (!ok) return;
      try {
        await Store.remove('bills', id);
        this.state.bills = billList().filter(x => x.id !== id);
        this.toast('已删除', 'ok');
        this.refreshBillViews();
      } catch (e) { this.toast(e.message || '删除失败', 'err'); }
    },

    /* ---------- 入账：手动「已入账」与自动付共用 ---------- */
    /* 该账单该落到哪个大类/小类：优先用账单里选好的，老数据退回「固定支出」/ 收入大类 + 类型名 */
    _billEntryTarget(b, ledgerId) {
      const st = billStatus(b, todayStr());
      const income = billIsIncome(b);
      const firstCatOfKind = k => ((this.catsOf(ledgerId).find(c => ((c.kind === 'income') ? 'income' : 'expense') === k) || {}).name || '');
      const cat = (b.cat && this.catByName(ledgerId, b.cat)) ? b.cat
        : income ? (firstCatOfKind('income') || (this.catByName(ledgerId, '综合收入') ? '综合收入' : ''))
          : (this.catByName(ledgerId, '固定支出') ? '固定支出' : ((this.catsOf(ledgerId).filter(c => c.kind !== 'income')[0] || {}).name || ''));
      const catObj = this.catByName(ledgerId, cat);
      const subs = (catObj && catObj.subs) || [];
      let sub = b.sub || b.btype || b.name || st.displayName;
      if (b.sub && subs.includes(b.sub)) sub = b.sub;
      else if (subs.includes(b.name)) sub = b.name;
      else if (subs.includes(b.btype)) sub = b.btype;
      return { cat, sub };
    },

    /* 结清某一期：先原子认领（防并发重复入账）→ 写 records → 回填关联
       by = 'manual'（用户点已入账）| 'auto'（到期自动扣款）
       返回 false 表示该期已被其他地方处理过，调用方应停止 */
    async _settleBill(b, occurrence, amount, by) {
      const prevPeriod = b.paid_period || '';
      const income = billIsIncome(b);
      const curLid = this.state.currentLedgerId || ((this.state.ledgers || [])[0] || {}).id;
      // 大类若不在当前账本（收入分类挂在别的账本）就写到拥有该大类的账本，账册里才能正确归类
      const owner = !this.catByName(curLid, b.cat) && (this.state.categories || []).find(c => c.name === b.cat);
      const ledgerId = (owner && owner.ledger_id) || curLid;
      if (!ledgerId) throw new Error('请先选择一个账本');
      const target = this._billEntryTarget(b, ledgerId);
      const nowIso = new Date().toISOString();
      const claimed = await Store.claimBillPeriod(b.id, occurrence, {
        paid_period: occurrence,
        paid_amount: amount,
        paid_by: by,
        paid_at: nowIso
      });
      if (!claimed) return false;
      Object.assign(b, { paid_period: occurrence, paid_amount: amount, paid_by: by, paid_at: nowIso });
      try {
        // 已入账就当天的账：应期还没到（提前入账）就记在今天，避免账册里出现未来日期的记录
        const entryDate = occurrence > todayStr() ? todayStr() : occurrence;
        const rec = await Store.insert('records', {
          ledger_id: ledgerId,
          category: target.cat,
          sub: target.sub,
          amount,
          note: (income ? '周期性收入：' : '周期性账单：') + (b.name || '账单') + (by === 'auto' ? (income ? '（自动入账）' : '（自动扣款）') : ''),
          date: entryDate,
          kind: income ? 'income' : 'expense',
          favorite: false,
          rating: 0,
          // 大类是「出租屋」的账单要打出租屋标记，才能出现在出租屋明细与统计里
          rental: target.cat === RENTAL_CAT
        });
        const rid = (rec && rec.id) || null;
        if (rec && rec.id) this.state.records.push(rec);
        await Store.update('bills', b.id, { paid_record_id: rid });
        b.paid_record_id = rid;
        return true;
      } catch (e) {
        // 入账失败要回滚认领，否则会出现「显示已支付但账册里没有记录」
        const back = { paid_period: prevPeriod, paid_amount: null, paid_by: '', paid_at: null, paid_record_id: null };
        Object.assign(b, back);
        try { await Store.update('bills', b.id, back); } catch (e2) { /* 尽力而为 */ }
        throw e;
      }
    },

    /* 账单改动后刷新看得见的地方：待办页、出租屋页（固定费用与待办同一份数据）、导航红点 */
    refreshBillViews() {
      if (this.state.route === 'bills') this.renderBills();
      else if (this.state.route === 'rental') this.renderRental();
      if (this.updateBillsBadge) this.updateBillsBadge();
    },

    /* ---------- 手动付：确认已入账 ---------- */
    async payBill(billId, dueDate, amountInput) {
      const b = billList().find(x => x.id === billId);
      if (!b) { this.toast('账单不存在'); return false; }
      if (billAutoReady(b)) { this.toast('该账单为自动付，到期会自动入账'); return false; }
      const income = billIsIncome(b);
      const today = todayStr();
      const st = billStatus(b, today);
      const occurrence = dueDate || st.dueDate || st.nextDate;
      if (!occurrence) { this.toast('该账单暂无应期'); return false; }
      if (b.paid_period && b.paid_period >= occurrence) { this.toast('该期已入账'); return false; }

      // 金额来源：卡片输入框 > 预设金额 > 弹窗补填（其它入口调用时兜底）；收入允许负数
      let amount = billAmountOK(b, amountInput) ? Number(amountInput) : Number(b.preset_amount);
      if (!billAmountOK(b, amount)) {
        const raw = await this.promptDialog('填写实际金额', '本期「' + (b.name || st.displayName) + '」实际' + (income ? '收入' : '支付') + '金额（元' + (income ? '，可填负数' : '') + '）', '');
        if (raw == null) return false;
        amount = Number(raw);
        if (!billAmountOK(b, amount)) { this.toast('请输入正确金额', 'err'); return false; }
      }

      try {
        const ok = await this._settleBill(b, occurrence, amount, 'manual');
        if (!ok) { this.toast('该期已入账'); return false; }
        this.toast('已入账 ' + billAmountText(amount, income) + '，已记入账册', 'ok');
        this.refreshBillViews();
        return true;
      } catch (e) {
        this.toast(e.message || '入账失败', 'err');
        return false;
      }
    },

    /* ---------- 自动付：到期自动入账 ---------- */
    /* 打开应用 / 页面切回 / 每 30 分钟跑一次；与服务端 pg_cron 互为兜底，
       两边都靠 paid_period 原子认领，谁先到谁入账，不会重复。 */
    async autoSettleBills() {
      if (this._autoSettling) return 0;
      if (Store.mode !== 'supabase' && !(Store.user)) return 0;
      this._autoSettling = true;
      let settled = 0;
      try {
        const today = todayStr();
        const list = billList().slice();
        for (const b of list) {
          if (b.paused || !billAutoReady(b)) continue;   // 暂停 / 缺预设金额 → 降级走手动
          if (b.end_mode === 'date' && b.end_date && today > b.end_date) continue;
          const amt = Number(b.preset_amount);
          const due = billOccurrencesUntil(b, today).filter(d => d > (b.paid_period || ''));
          for (const occ of due.slice(0, 24)) {
            let ok = false;
            try { ok = await this._settleBill(b, occ, amt, 'auto'); }
            catch (e) { console.warn('自动付入账失败', e); break; }
            if (!ok) break;   // 已被服务端定时任务处理
            settled++;
          }
        }
        if (settled) {
          if (this.state.route === 'bills') this.renderBills();
          else if (this.updateBillsBadge) this.updateBillsBadge();
        }
      } finally {
        this._autoSettling = false;
      }
      return settled;
    },

    /* ---------- 账单详情（只读）：点卡片信息区进入 ---------- */
    openBillDetail(billId) {
      const b = billList().find(x => x.id === billId);
      if (!b) return this.toast('账单不存在', 'err');
      const today = todayStr();
      const st = billStatus(b, today);
      const base = billAutoBase(b);
      const income = billIsIncome(b);
      const isAuto = billIsAuto(b);
      const amt = Number(b.preset_amount);
      const paidPeriod = b.paid_period || '';
      const paidAmt = Number(b.paid_amount);

      // 期次清单：从「生效起点」枚举到结束日期（自动付不会出现创建日之前的期次）
      const limit = (b.end_mode === 'date' && b.end_date) ? b.end_date : '2100-12-31';
      const terms = [];
      for (let k = 0; k < 600; k++) {
        const d = billOccurrence(base, k);
        if (d > limit) break;
        if (base.start_date && d < base.start_date) continue;
        terms.push({ d, paid: !!(paidPeriod && paidPeriod >= d) });
      }
      const firstUnpaid = terms.findIndex(t => !t.paid);
      const from = Math.max(0, (firstUnpaid === -1 ? terms.length : firstUnpaid) - 1);
      const shown = terms.slice(from, from + 5);

      const remain = (st.paused || st.ended || st.paid) ? ''
        : (st.daysSince != null && st.daysSince > 0) ? '已过 ' + st.daysSince + ' 天'
          : st.daysSince === 0 ? '今天到期'
            : (st.daysTo != null ? st.daysTo + ' 天后' : '');
      const statusText = st.paused ? '已暂停' : st.ended ? '已结束'
        : st.paid ? (b.paid_by === 'auto' ? '已自动入账' : '已入账')
          : st.label;   // 未入账时沿用状态机的文案（待支付 / 待自动入账）
      const endText = (b.end_mode === 'date' && b.end_date) ? b.end_date : '永不结束';
      const paidAtText = b.paid_at ? (() => {
        const d = new Date(b.paid_at);
        return isNaN(d.getTime()) ? '' : d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      })() : '';

      const item = (label, value) => `<div class="bd-item"><span>${esc(label)}</span><b>${value}</b></div>`;

      const mask = this.openModal(`
        <div class="modal-title">账单详情<button class="icon-btn" style="display:flex" data-close>✕</button></div>
        <div class="bd-head">
          <div class="bill-ico" style="background:${st.meta.color}1F;color:${st.meta.color}">${st.meta.emoji}</div>
          <div class="bd-head-main">
            <div class="bd-name">${esc(b.name || st.displayName)}</div>
            <div class="bd-sub">${esc(b.cat || '未分类')}${b.sub ? ' / ' + esc(b.sub) : ''} · ${esc(billDueText(b))}</div>
          </div>
          <div class="bd-badges">
            <span class="badge ${income ? 'badge-income' : 'badge-expense'}">${income ? '收入' : '支出'}</span>
            <span class="badge badge-${st.cls}">${esc(statusText)}</span>
            <span class="badge ${isAuto ? 'badge-auto' : 'badge-gray'}">${isAuto ? '自动' : '手动'}</span>
          </div>
        </div>
        <div class="bd-grid">
          ${item('本期应期', st.dueDate ? esc(billDateText(st.dueDate, true)) + (remain ? '（' + esc(remain) + '）' : '') : '—')}
          ${item('预设金额', amt ? billAmountText(amt, income) : '未设置')}
          ${item('开始日期', esc(b.start_date || '—'))}
          ${item('结束日期', esc(endText))}
          ${st.nextDate ? item('下次到期', esc(billDateText(st.nextDate, true))) : ''}
          ${b.note ? item('备注', esc(b.note)) : ''}
        </div>
        ${paidPeriod ? `
        <div class="bd-sec">最近一次入账</div>
        <div class="bd-paid${income ? ' income' : ''}">
          <b>${billAmountText(paidAmt, income)}</b>
          <span>${esc(billDateText(paidPeriod, true))} 的期次 · ${b.paid_by === 'auto' ? (income ? '自动入账' : '自动扣款') : '手动确认'}${paidAtText ? ' · ' + paidAtText + ' 入账' : ''}</span>
          ${b.paid_record_id ? '<em class="bd-tag">已记入账册</em>' : '<em class="bd-tag gray">账册记录已删除</em>'}
        </div>` : ''}
        <div class="bd-sec">期次（共 ${terms.length} 期）</div>
        <div class="bd-terms">
          ${shown.length ? shown.map(t => `<div class="bd-term${t.paid ? ' paid' : ''}">
            <span>${esc(billDateText(t.d, true))}</span>
            <em>${t.paid ? (b.paid_by === 'auto' ? '已自动入账' : '已入账') : (t.d === st.dueDate ? esc(statusText) : (income ? '未入账' : '未付'))}</em>
          </div>`).join('') : '<div class="bd-empty">该周期内没有应期</div>'}
          ${terms.length > shown.length ? '<div class="bd-more">仅显示当前附近的期次</div>' : ''}
        </div>
        <div class="modal-acts">
          <button class="btn btn-ghost" data-bd-edit style="margin-right:auto">编辑账单</button>
          ${b.paid_record_id && b.paid_by === 'auto' ? '<button class="btn btn-ghost" data-bd-fix>修正金额</button>' : ''}
          <button class="btn btn-primary" data-close>关闭</button>
        </div>
      `, true, '', 'form-mask');

      const editBtn = mask.querySelector('[data-bd-edit]');
      if (editBtn) editBtn.onclick = () => { this.closeModal(); this.openBillModal(b.id); };
      const fixBtn = mask.querySelector('[data-bd-fix]');
      if (fixBtn) fixBtn.onclick = async () => {
        const ok = await this.correctBillAmount(b.id);   // 输入框压在详情之上
        if (ok) this.closeModal();
      };
    },

    /* ---------- 修正自动入账金额（只改这一笔，不动预设金额） ---------- */
    async correctBillAmount(billId) {
      const b = billList().find(x => x.id === billId);
      if (!b) return false;
      if (!b.paid_record_id) { this.toast('这一期没有关联的账册记录，无法修正'); return false; }
      const raw = await this.promptDialog(
        '修正入账金额',
        (b.name || '账单') + ' · ' + billDateText(b.paid_period) + ' 的实际金额（只改这一笔，不改预设金额' + (billIsIncome(b) ? '，可填负数' : '') + '）',
        String(Number(b.paid_amount) || '')
      );
      if (raw == null) return false;
      const amount = Number(raw);
      if (!billAmountOK(b, amount)) { this.toast('请输入正确金额', 'err'); return false; }
      try {
        await Store.update('records', b.paid_record_id, { amount });
        await Store.update('bills', b.id, { paid_amount: amount });
        b.paid_amount = amount;
        const rec = (this.state.records || []).find(r => r.id === b.paid_record_id);
        if (rec) rec.amount = amount;
        this.toast('已修正为 ' + billAmountText(amount, billIsIncome(b)) + '，预设金额不变', 'ok');
        this.renderBills();
        return true;
      } catch (e) {
        this.toast(e.message || '修正失败', 'err');
        return false;
      }
    },

    /* ---------- 出租屋固定费用并入待办账单（一次性，幂等） ----------
       出租屋页的「固定费用」原来存在 budgets（月金额）里，现在统一为待办账单：
       每项房租 / 水费 / 电费…各建一条每月账单，金额沿用原月金额，
       本月已经记过账的直接标记为已入账，不会重复入账。 */
    async migrateRentalBills() {
      if (Store.mode === 'supabase' && Store.billsMissing) return 0;
      const key = 'fin_rental_bills_' + ((Store.user && Store.user.email) || '');
      try { if (localStorage.getItem(key)) return 0; } catch (e) { /* 隐私模式照常跑 */ }
      const budgets = (this.state.budgets || []).filter(x => x.category === RENTAL_CAT && Number(x.amount) > 0);
      const ym = thisMonth();
      let n = 0;
      for (const bud of budgets) {
        // 已经有一条同名/近名的账单就不再建（如待办里已有「绿地物业费」，别再补一条「物业费」）
        const same = (this.state.bills || []).some(x => {
          const name = String(x.name || ''), sub = String(x.sub || '');
          return name === bud.sub || sub === bud.sub ||
            (name && (name.includes(bud.sub) || bud.sub.includes(name)));
        });
        if (same) continue;
        const paidRec = (this.state.records || []).find(r => r.rental && r.sub === bud.sub && monthOf(r.date) === ym);
        const dueDay = paidRec ? Number(String(paidRec.date).slice(8, 10)) : 1;
        const row = {
          name: bud.sub, cat: RENTAL_CAT, sub: bud.sub,
          cycle: 'monthly', cycle_months: 1, due_day: dueDay || 1, due_month: 1,
          start_date: ym + '-01', end_mode: 'never', end_date: '',
          preset_amount: Number(bud.amount) || 0, payment_method: 'manual', note: ''
        };
        row.paid_period = paidRec ? (billOccurrenceInMonth(row, ym) || '') : '';
        try {
          const saved = await Store.insert('bills', row);
          if (saved) { this.state.bills.push(saved); n++; }
        } catch (e) { console.warn('出租屋固定费用迁移失败', bud.sub, e); }
      }
      try { localStorage.setItem(key, '1'); } catch (e) { /* ignore */ }
      return n;
    },

    /* ---------- 导航红点 ---------- */
    updateBillsBadge() {
      const badge = document.getElementById('bills-badge');
      if (!badge) return;
      const today = todayStr();
      let n = 0;
      billList().forEach(b => {
        if (b.paused) return;
        if (billAutoReady(b)) return;   // 自动付由到期自动入账，不产生待付红点
        const st = billStatus(b, today);
        const inWindow = st.state !== 'paid' && st.state !== 'ended' && st.daysSince != null && st.daysSince >= -3 && st.daysSince <= 3;
        if (st.state === 'overdue' || inWindow) n++;
      });
      if (n > 0) {
        badge.textContent = n > 99 ? '99+' : String(n);
        badge.hidden = false;
      } else {
        badge.textContent = '';
        badge.hidden = true;
      }
    }
  });
})();
