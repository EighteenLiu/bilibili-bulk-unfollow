// ==UserScript==
// @name         B 站批量取关
// @namespace    local.bilibili.follow-cleanup
// @version      1.5.0
// @description  扫描自己的关注名单，保留互粉和特别关注，确认后逐个取关
// @match        https://space.bilibili.com/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  const panelId = 'bilibili-follow-cleanup';
  if (document.getElementById(panelId)) return;

  const all = { id: '-1', name: '全部关注' };
  const quiet = { id: '-2', name: '悄悄关注' };
  const special = { id: '-10', name: '特别关注' };
  const groups = [quiet, all];
  const mutualStatus = '已互粉';
  const removable = new Set(['已关注', '悄悄关注']);
  const notFollowed = new Set(['关注', '回关']);
  const pageSize = 24;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const readText = node => node?.textContent.trim() ?? '';
  const account = () => location.pathname.match(/^\/(\d+)\/relation\/follow\/?$/)?.[1];
  const ownerButton = () => document.querySelector('.follow-main-title-batch');
  const followMain = () => document.querySelector('.follow-main');
  const content = () => followMain()?.querySelector('.relation-content');
  // 分页栏和空列表提示位于 .relation-content 外侧。
  const pagination = () => followMain()?.querySelector('.vui_pagenation');
  const progressKey = uid => `bilibili-follow-cleanup-progress:${uid}`;

  function readProgress(uid) {
    try {
      const record = JSON.parse(sessionStorage.getItem(progressKey(uid)) || 'null');
      if (record?.uid !== uid || !Array.isArray(record.approved) ||
          !Array.isArray(record.confirmed) || !Array.isArray(record.protected)) return null;
      return {
        uid,
        approved: new Set(record.approved),
        confirmed: new Set(record.confirmed),
        protected: new Set(record.protected),
      };
    } catch (error) {
      return null;
    }
  }

  function saveProgress(progress) {
    try {
      sessionStorage.setItem(progressKey(progress.uid), JSON.stringify({
        uid: progress.uid,
        approved: [...progress.approved],
        confirmed: [...progress.confirmed],
        protected: [...progress.protected],
      }));
    } catch (error) {
      // 页面内仍保留进度，直到关闭或刷新。
    }
  }

  function clearProgress(uid) {
    try {
      sessionStorage.removeItem(progressKey(uid));
    } catch (error) {
      // 存储不可用时仍能正常结束当前任务。
    }
  }

  function groupItem(group) {
    const links = document.querySelectorAll('.relation-aside .follow-sidebar-item > a');
    return Array.from(links).find(link => new URL(link.href).searchParams.get('tagid') === group.id);
  }

  function inGroup(group) {
    if (!groupItem(group)?.querySelector('.vui_sidebar-item--active')) return false;
    const tag = new URLSearchParams(location.search).get('tagid') ?? '-1';
    const heading = document.querySelector('.follow-main-title');
    return tag === group.id || readText(heading?.firstChild) === group.name;
  }

  function groupCount(group) {
    const value = readText(groupItem(group)?.querySelector('.vui_sidebar-item-right'));
    return /^\d+$|^\d{1,3}(?:[,，]\d{3})+$/.test(value) ? Number(value.replace(/[,，]/g, '')) : null;
  }

  function pageNumber() {
    const pager = pagination();
    if (!pager) return 1;
    return Number(readText(pager.querySelector('[aria-current="page"]')));
  }

  function rows() {
    return Array.from(content()?.querySelectorAll('.items .relation-card') ?? [], card => {
      const uid = card.querySelector('.relation-card-avatar')?.dataset.userProfileId;
      const name = readText(card.querySelector('.relation-card-info__uname'));
      const button = card.querySelector('.relation-card-info-option .follow-btn__trigger');
      return { uid, name, button };
    });
  }

  function pageIssue() {
    if (!content()) return '关注列表尚未加载。请等待页面加载，或刷新后重试。';
    const owner = ownerButton();
    if (!owner && !groupItem(quiet)) {
      return '当前页面未识别为自己的关注列表。请登录后从头像菜单打开自己的个人空间，再点击「关注」。';
    }
    const search = content()?.querySelector('input.fav-list-header-filter__search, .fav-list-header-filter__search input');
    if ((owner && readText(owner) !== '批量操作') || search?.value) {
      return '请退出 B 站自带的批量操作或搜索，再扫描。';
    }
    return '';
  }

  function checkAccount(task, allowStop = true) {
    if (account() !== task.uid) throw new Error('当前页面已离开自己的关注列表。');
    const issue = pageIssue();
    if (issue) throw new Error(issue);
    if (allowStop && task.stopped) throw new Error('已手动停止。');
  }

  async function waitFor(read, message, timeout = 10000) {
    const deadline = performance.now() + timeout;
    do {
      const value = read();
      if (value) return value;
      await wait(100);
    } while (performance.now() < deadline);
    throw new Error(typeof message === 'function' ? message() : message);
  }

  async function loadPage(task, group, page, action, ready) {
    checkAccount(task);
    if (action) {
      action.click();
      // B 站切换分组或翻页后先清空列表，再加载这一页。
      await wait(200);
    }
    return waitFor(() => {
      checkAccount(task);
      if (!inGroup(group) || pageNumber() !== page || !content()) return null;
      return ready();
    }, () => {
      const details = readText(pagination()?.querySelector('.vui_pagenation-go__count')) || '未显示分页栏';
      return `${group.name}第 ${page} 页未通过校验。当前页 ${pageNumber()}，读到 ${rows().length} 张卡片，侧栏 ${groupCount(group) ?? '未知'} 人，${details}。`;
    });
  }

  function pageControl(page) {
    const button = Array.from(pagination()?.querySelectorAll('.vui_pagenation--btn-num') ?? [])
      .find(node => readText(node) === String(page));
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') {
      throw new Error(`找不到可用的第 ${page} 页按钮。`);
    }
    return button;
  }

  function switchControl(group) {
    const item = groupItem(group)?.querySelector('.vui_sidebar-item');
    if (!item) throw new Error(`找不到「${group.name}」，请使用电脑端简体中文关注页。`);
    return item;
  }

  function loadedRows(group, total, page) {
    if (total === null) return null;
    const list = rows();
    if (total === 0) {
      return list.length === 0 && followMain()?.querySelector('.relation-content-empty > p') ? list : null;
    }
    const countText = readText(pagination()?.querySelector('.vui_pagenation-go__count'));
    const pagingCount = countText.match(/^共\s*(\d+)\s*页\s*\/\s*(\d+)\s*个/);
    // 关注页每页 24 人。多页时也用分页栏的总数交叉核对。
    if (total > pageSize && (!pagingCount || Number(pagingCount[2]) !== total ||
        Number(pagingCount[1]) !== Math.ceil(total / pageSize))) return null;
    const expected = Math.min(pageSize, total - (page - 1) * pageSize);
    if (list.length !== expected) return null;
    if (list.some(row => !/^\d+$/.test(row.uid ?? '') || !row.name)) {
      throw new Error(`${group.name}第 ${page} 页有无法识别的账号。请刷新页面后重新扫描。`);
    }
    if (group !== special && list.some(row => {
      const status = readText(row.button);
      return !row.button?.classList.contains('gray') || (status !== mutualStatus && !removable.has(status));
    })) {
      throw new Error(`${group.name}第 ${page} 页有无法确认关注状态的账号。请刷新页面后重新扫描。`);
    }
    return list;
  }

  async function scanGroup(task, group, label = '扫描') {
    say(`${label}${group.name}…`);
    if (!groupItem(group)) document.querySelector('.relation-aside .relation-collapse-more')?.click();
    await waitFor(() => {
      checkAccount(task);
      return groupCount(group) !== null;
    }, `无法读取「${group.name}」分组或人数。请刷新关注页后重试。`);
    if (group !== all && groupCount(group) === 0) return { users: [], pages: [] };

    // 重新进入分组，让 B 站刷新数据并回到第一页。
    if (inGroup(group)) {
      const other = group === all ? quiet : all;
      await loadPage(task, other, 1, switchControl(other), () => loadedRows(other, groupCount(other), 1));
    }
    const first = await loadPage(task, group, 1, switchControl(group), () => loadedRows(group, groupCount(group), 1));
    const total = groupCount(group);
    const snapshot = list => list.map(({ uid, name, button }) => ({ uid, name, mutual: readText(button) === mutualStatus }));
    const pages = [snapshot(first)];
    const totalPages = Math.ceil(total / pageSize);
    for (let page = 2; page <= totalPages; page++) {
      say(`${label}${group.name}第 ${page} / ${totalPages} 页…`);
      const list = await loadPage(task, group, page, pageControl(page), () => loadedRows(group, total, page));
      pages.push(snapshot(list));
    }
    const users = pages.flat();
    if (users.length !== total || new Set(users.map(user => user.uid)).size !== total || groupCount(group) !== total) {
      throw new Error(`${group.name}的人数在扫描时发生变化。请重新扫描。`);
    }
    return { users, pages: pages.map(list => list.map(row => row.uid)) };
  }

  async function scanRoster(task, label) {
    const specialUsers = await scanGroup(task, special, label);
    const specialIds = new Set(specialUsers.users.map(user => user.uid));
    const mutualIds = new Set();
    const lists = new Map();
    const users = new Map();
    for (const group of groups) {
      const result = await scanGroup(task, group, label);
      lists.set(group, result);
      for (const { uid, name, mutual } of result.users) {
        if (mutual) mutualIds.add(uid);
        users.set(uid, { uid, name });
      }
    }
    for (const [group, count] of [[special, specialIds.size], ...groups.map(group => [group, lists.get(group).users.length])]) {
      if (groupCount(group) !== count) throw new Error(`${group.name}人数已变化，请重新扫描。`);
    }
    return { lists, users, specialIds, mutualIds };
  }

  function requireSameUsers(expected, actual, message) {
    const uids = new Set(expected);
    if (uids.size !== actual.length || new Set(actual).size !== uids.size ||
        actual.some(uid => !uids.has(uid))) throw new Error(message);
  }

  async function removeUser(task, group, page, uid, protectedIds, specialCount) {
    checkAccount(task);
    if (protectedIds.has(uid)) return;
    if (groupCount(special) !== specialCount) throw new Error('特别关注人数已变化，请重新扫描。');
    const row = rows().find(item => item.uid === uid);
    if (!inGroup(group) || pageNumber() !== page || !row?.button?.classList.contains('gray')) {
      throw new Error(`无法确认 UID ${uid} 的取关按钮。请重新扫描。`);
    }
    const state = readText(row.button);
    if (state === mutualStatus) {
      protectedIds.add(uid);
      task.progress.protected.add(uid);
      saveProgress(task.progress);
      return;
    }
    if (!removable.has(state)) throw new Error(`无法确认 UID ${uid} 的关注状态。请重新扫描。`);
    const previousToasts = new Set(document.querySelectorAll('.vui_toast--wrapper'));
    row.button.click();
    await waitFor(() => {
      checkAccount(task, false);
      if (!inGroup(group) || pageNumber() !== page) throw new Error('取关时页面发生切换，请重新扫描。');
      const status = rows().find(item => item.uid === uid)?.button;
      if (notFollowed.has(readText(status)) &&
          status.matches('.unfollow, .be-followed')) return true;
      const toast = Array.from(document.querySelectorAll('.vui_toast--wrapper'))
        .find(item => !previousToasts.has(item) && readText(item) && !readText(item).startsWith('取消关注成功'));
      if (toast) throw new Error(`UID ${uid} 的操作返回「${readText(toast)}」。`);
      return false;
    }, `未能确认 UID ${uid} 的取关结果。`);
    task.removed.add(uid);
    task.progress.confirmed.add(uid);
    saveProgress(task.progress);
    await wait(1100);
  }

  async function applyPreview(task, progress, initialPreview = null) {
    task.progress = progress;
    const fresh = await scanRoster(task, '核对');
    if (initialPreview) {
      for (const group of groups) {
        const approved = initialPreview.lists.get(group).users.map(user => user.uid);
        const actual = fresh.lists.get(group).users.map(user => user.uid);
        requireSameUsers(approved, actual, `${group.name}已变化，请重新扫描。`);
      }
    }
    for (const uid of [...fresh.specialIds, ...fresh.mutualIds]) progress.protected.add(uid);
    saveProgress(progress);
    const protectedIds = new Set([...progress.protected, ...progress.confirmed]);
    for (const uid of fresh.users.keys()) {
      if (!progress.approved.has(uid)) protectedIds.add(uid);
    }

    for (const group of [all, quiet]) {
      if (!fresh.lists.get(group).users.some(user => !protectedIds.has(user.uid))) continue;
      const current = group === all ? fresh.lists.get(all) : await scanGroup(task, quiet, '核对');
      const currentUids = new Set(current.users.map(user => user.uid));
      const expected = fresh.lists.get(group).users.map(user => user.uid)
        .filter(uid => !task.removed.has(uid) || currentUids.has(uid));
      requireSameUsers(expected, Array.from(currentUids), `${group.name}已变化，请重新扫描。`);

      for (let page = current.pages.length; page >= 1; page--) {
        const expectedPage = current.pages[page - 1];
        if (!expectedPage.length) continue;
        if (page !== current.pages.length) {
          await loadPage(task, group, page, pageControl(page), () => {
            const list = rows();
            return list.length === expectedPage.length ? list : null;
          });
        }
        requireSameUsers(expectedPage, rows().map(row => row.uid), `${group.name}第 ${page} 页的名单已变化。`);
        for (const uid of expectedPage) {
          if (protectedIds.has(uid)) continue;
          const name = fresh.users.get(uid).name;
          say(`累计已确认取关 ${progress.confirmed.size} 人，正在核对 ${name}（UID ${uid}）…`);
          await removeUser(task, group, page, uid, protectedIds, fresh.specialIds.size);
        }
      }
    }

    const remaining = await scanRoster(task, '复查');
    const unchecked = Array.from(remaining.users.keys()).filter(uid =>
      progress.approved.has(uid) && !protectedIds.has(uid) && !remaining.specialIds.has(uid) && !remaining.mutualIds.has(uid));
    if (unchecked.length) throw new Error(`原名单中仍有 ${unchecked.length} 人待处理。`);
    return remaining.users.size;
  }

  const host = document.createElement('div');
  host.id = panelId;
  host.hidden = true;
  const ui = host.attachShadow({ mode: 'open' });
  ui.innerHTML = `
    <style>
      :host([hidden]) { display: none; }
      section { position: fixed; right: 18px; bottom: 18px; z-index: 2147483647;
        width: min(350px, calc(100vw - 72px)); padding: 16px; color: #172230;
        background: #fff; border: 1px solid #d3e1e9; border-radius: 12px;
        box-shadow: 0 8px 28px #17223025; font: 14px/1.55 system-ui, sans-serif; }
      h2 { margin: 0; font-size: 17px; }
      p { margin: 8px 0 12px; overflow-wrap: anywhere; }
      div { display: flex; flex-wrap: wrap; gap: 8px; }
      button { border: 1px solid #a8c3d3; border-radius: 6px; padding: 5px 9px;
        background: white; color: #163b51; cursor: pointer; font: inherit; }
      button:disabled { opacity: .45; cursor: default; }
      #scan { background: #08648c; color: white; border-color: #08648c; }
      #start { color: #af2738; }
      details { margin-top: 10px; }
      ul { max-height: 150px; overflow: auto; margin: 5px 0 0; padding-left: 22px; }
      li { overflow-wrap: anywhere; }
    </style>
    <section aria-label="B 站批量取关">
      <h2>B 站批量取关</h2>
      <p id="page-issue" hidden></p>
      <p id="status" role="status">扫描当前账号的关注名单。</p>
      <div>
        <button type="button" id="scan">扫描名单</button>
        <button type="button" id="start" disabled>取关待处理用户</button>
        <button type="button" id="resume" hidden>继续取关</button>
        <button type="button" id="stop" hidden>停止</button>
        <button type="button" id="export" disabled>导出名单</button>
      </div>
      <details hidden><summary>查看名单</summary><ul></ul></details>
    </section>`;
  document.body.append(host);

  const pageNotice = ui.getElementById('page-issue');
  const status = ui.getElementById('status');
  const scan = ui.getElementById('scan');
  const start = ui.getElementById('start');
  const resume = ui.getElementById('resume');
  const stop = ui.getElementById('stop');
  const exportButton = ui.getElementById('export');
  const details = ui.querySelector('details');
  const list = ui.querySelector('ul');
  let preview = null;
  let running = null;
  let progress = account() ? readProgress(account()) : null;
  const say = message => { status.textContent = message; };
  if (progress) say(`保留了上次任务的名单，已确认取关 ${progress.confirmed.size} 人。处理完网页提示后，可点击「继续取关」。`);

  function render() {
    const uid = account();
    host.hidden = !uid;
    if (!uid) return;
    const issue = pageIssue();
    if (pageNotice.textContent !== issue) pageNotice.textContent = issue;
    pageNotice.hidden = !issue || Boolean(running);
    status.hidden = !pageNotice.hidden && !preview && !progress;
    const usablePreview = preview?.uid === uid && Boolean(preview?.users.size);
    const canResume = progress?.uid === uid;
    scan.disabled = Boolean(running) || Boolean(issue);
    start.disabled = scan.disabled || !usablePreview || !preview.candidates.length || preview.used;
    resume.hidden = !canResume;
    resume.disabled = scan.disabled;
    exportButton.disabled = !usablePreview;
    stop.hidden = !running;
    stop.disabled = Boolean(running?.stopped);
    details.hidden = !usablePreview;
  }

  async function run(operation, isRemoval = false) {
    if (running || !account() || pageIssue()) return;
    const task = { uid: account(), stopped: false, removed: new Set() };
    running = task;
    render();
    try {
      await navigator.locks.request('bilibili-follow-cleanup', { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('另一个标签页正在处理关注名单。');
        checkAccount(task);
        await operation(task);
      });
    } catch (error) {
      const saved = isRemoval && progress?.uid === task.uid ? progress : null;
      say(saved ? `任务已暂停，累计已确认取关 ${saved.confirmed.size} 人。${error.message} 请完成网页提示的验证或其他操作，然后点击「继续取关」。` : error.message);
    } finally {
      running = null;
      render();
    }
  }

  scan.addEventListener('click', () => run(async task => {
    preview = null;
    list.replaceChildren();
    render();
    const roster = await scanRoster(task, '扫描');
    const { lists, users, specialIds, mutualIds } = roster;
    if (pageNumber() > 1) {
      const total = lists.get(all).users.length;
      await loadPage(task, all, 1, pageControl(1), () => loadedRows(all, total, 1));
    }
    const candidates = Array.from(users.values()).filter(({ uid }) => !specialIds.has(uid) && !mutualIds.has(uid));
    preview = { ...roster, uid: task.uid, candidates, used: false };
    list.replaceChildren(...Array.from(users.values(), ({ uid, name }) => {
      const item = document.createElement('li');
      const marks = [];
      if (specialIds.has(uid)) marks.push('特别关注');
      if (mutualIds.has(uid)) marks.push('互粉');
      item.textContent = `${name}（UID ${uid}）${marks.length ? ` · 保留：${marks.join('、')}` : ''}`;
      return item;
    }));
    const keptCount = users.size - candidates.length;
    say(`扫描完成。全部关注 ${lists.get(all).users.length} 人，悄悄关注 ${lists.get(quiet).users.length} 人。保留 ${keptCount} 人，待取关 ${candidates.length} 人。`);
  }));

  start.addEventListener('click', () => {
    const plan = preview;
    if (running || !plan || plan.used || plan.uid !== account() || !plan.candidates.length || pageIssue()) return;
    if (!window.confirm(`确认在 B 站账号 UID ${plan.uid} 上取关最多 ${plan.candidates.length} 人？互粉和特别关注会保留。`)) return;
    run(async task => {
      plan.used = true;
      progress = {
        uid: plan.uid,
        approved: new Set(plan.candidates.map(user => user.uid)),
        confirmed: new Set(),
        protected: new Set([...plan.specialIds, ...plan.mutualIds]),
      };
      saveProgress(progress);
      await finishProgress(task, progress, plan);
    }, true);
  });

  async function finishProgress(task, saved, initialPreview = null) {
    const kept = await applyPreview(task, saved, initialPreview);
    say(`累计已确认取关 ${saved.confirmed.size} 人，当前关注及悄悄关注共 ${kept} 人。原待处理名单已核对完毕。`);
    clearProgress(saved.uid);
    progress = null;
  }

  resume.addEventListener('click', () => {
    const saved = progress;
    if (running || !saved || saved.uid !== account() || pageIssue()) return;
    if (!window.confirm('请确认已经完成 B 站网页提示的验证，且网页允许继续操作。将重新核对上次确认的名单。')) return;
    run(task => finishProgress(task, saved), true);
  });

  stop.addEventListener('click', () => {
    if (!running) return;
    running.stopped = true;
    say('正在停止…');
    render();
  });

  exportButton.addEventListener('click', () => {
    if (!preview || preview.uid !== account() || !preview.users.size) return;
    const now = new Date();
    const saved = {
      account: preview.uid,
      scannedUsers: Array.from(preview.users.values()),
      toUnfollow: preview.candidates,
      mutualIds: Array.from(preview.mutualIds),
      specialIds: Array.from(preview.specialIds),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(saved, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${now.getMonth() + 1}.${now.getDate()}B站关注名单.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  render();
  setInterval(render, 400);
})();
