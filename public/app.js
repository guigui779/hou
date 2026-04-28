// ─── State ───────────────────────────────────────────────────────────────────
let TOKEN = localStorage.getItem('admin_token') || '';
let lines = [], invites = [], settings = {};

// ─── Utilities ───────────────────────────────────────────────────────────────
async function api(method, url, body) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json', 'x-admin-token': TOKEN }
  };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function toast(msg, type = 'success') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'show ' + type;
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.className = ''; }, 2800);
}

function fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { hour12: false })
    .replace(/\//g, '-').replace(',', '');
}

function inviteStatus(inv) {
  const now = new Date();
  if (inv.validFrom && new Date(inv.validFrom) > now) return 'pending';
  if (inv.validUntil && new Date(inv.validUntil) < now) return 'expired';
  if (inv.maxUses !== null && inv.maxUses !== undefined && inv.uses >= inv.maxUses) return 'exhausted';
  return 'active';
}

function statusBadge(inv) {
  const s = inviteStatus(inv);
  const map = {
    active:    ['badge-green', '有效'],
    expired:   ['badge-red',   '已过期'],
    exhausted: ['badge-orange','已用完'],
    pending:   ['badge-blue',  '待生效']
  };
  const [cls, label] = map[s] || ['badge-gray', '未知'];
  return `<span class="badge ${cls}">${label}</span>`;
}

function closeModal(id) { document.getElementById(id).style.display = 'none'; }
function openModal(id)  { document.getElementById(id).style.display = 'flex'; }
function closeModalOnBg(e, id) { if (e.target === e.currentTarget) closeModal(id); }

// ─── Auth ────────────────────────────────────────────────────────────────────
async function doLogin() {
  const pw = document.getElementById('login-pw').value;
  try {
    const data = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw })
    }).then(r => r.json());

    if (data.error) throw new Error(data.error);
    TOKEN = data.token;
    localStorage.setItem('admin_token', TOKEN);
    document.getElementById('login-overlay').style.display = 'none';
    document.getElementById('app').style.display = '';
    initApp();
  } catch (err) {
    document.getElementById('login-err').textContent = err.message;
  }
}

document.getElementById('login-pw').addEventListener('keydown', e => {
  if (e.key === 'Enter') doLogin();
});

function logout() {
  TOKEN = '';
  localStorage.removeItem('admin_token');
  location.reload();
}

async function checkAuth() {
  if (!TOKEN) return false;
  try {
    await api('GET', '/api/invites'); // Protected endpoint as auth check
    return true;
  } catch {
    return false;
  }
}

// ─── Init ─────────────────────────────────────────────────────────────────────
async function initApp() {
  await Promise.all([loadLines(), loadInvites(), loadSettings()]);
  setupTabs();
}

function setupTabs() {
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById('panel-' + tab.dataset.tab).classList.add('active');
    });
  });
}

// ─── Lines ────────────────────────────────────────────────────────────────────
async function loadLines() {
  lines = await api('GET', '/api/lines');
  renderLines();
  renderLineStats();
  refreshLineSelect();
}

function renderLineStats() {
  document.getElementById('lines-stats').innerHTML = `
    <div class="stat-card"><div class="num">${lines.length}</div><div class="lbl">线路总数</div></div>
  `;
}

function renderLines() {
  const tbody = document.getElementById('lines-tbody');
  if (!lines.length) {
    tbody.innerHTML = '<tr class="empty-row"><td colspan="4">暂无线路，点击右上角「添加线路」</td></tr>';
    return;
  }
  tbody.innerHTML = lines.map(l => `
    <tr>
      <td><span class="badge badge-gray">${l.id}</span></td>
      <td>${l.label}</td>
      <td style="font-family:monospace;font-size:12px;color:#1565c0">${l.url}</td>
      <td>
        <button class="btn btn-secondary btn-sm" onclick="showEditLine('${l.id}')">编辑</button>
        <button class="btn btn-danger btn-sm" style="margin-left:6px" onclick="deleteLine('${l.id}')">删除</button>
      </td>
    </tr>
  `).join('');
}

function refreshLineSelect() {
  const sel = document.getElementById('settings-line-select');
  sel.innerHTML = '<option value="">-- 选择线路 --</option>' +
    lines.map(l => `<option value="${l.id}">${l.label}</option>`).join('');
  if (settings.serverURL) {
    const found = lines.find(l => l.url === settings.serverURL);
    if (found) sel.value = found.id;
  }
}

function showAddLine() {
  document.getElementById('modal-line-title').textContent = '添加线路';
  document.getElementById('line-edit-id').value = '';
  document.getElementById('line-label').value = '';
  document.getElementById('line-url').value = '';
  openModal('modal-line');
}

function showEditLine(id) {
  const line = lines.find(l => l.id === id);
  if (!line) return;
  document.getElementById('modal-line-title').textContent = '编辑线路';
  document.getElementById('line-edit-id').value = id;
  document.getElementById('line-label').value = line.label;
  document.getElementById('line-url').value = line.url;
  openModal('modal-line');
}

async function saveLine() {
  const id    = document.getElementById('line-edit-id').value;
  const label = document.getElementById('line-label').value.trim();
  const url   = document.getElementById('line-url').value.trim();
  if (!label || !url) { toast('请填写名称和地址', 'error'); return; }
  try {
    if (id) {
      await api('PUT', `/api/lines/${id}`, { label, url });
      toast('线路已更新');
    } else {
      await api('POST', '/api/lines', { label, url });
      toast('线路已添加');
    }
    closeModal('modal-line');
    await loadLines();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function deleteLine(id) {
  const line = lines.find(l => l.id === id);
  if (!confirm(`确定删除线路「${line?.label}」？`)) return;
  try {
    await api('DELETE', `/api/lines/${id}`);
    toast('已删除');
    await loadLines();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ─── Invites ─────────────────────────────────────────────────────────────────
async function loadInvites() {
  invites = await api('GET', '/api/invites');
  renderInvites();
  renderInviteStats();
}

function renderInviteStats() {
  const active    = invites.filter(i => inviteStatus(i) === 'active').length;
  const expired   = invites.filter(i => inviteStatus(i) === 'expired').length;
  const total     = invites.length;
  document.getElementById('invites-stats').innerHTML = `
    <div class="stat-card"><div class="num">${total}</div><div class="lbl">邀请码总数</div></div>
    <div class="stat-card"><div class="num" style="color:#2e7d32">${active}</div><div class="lbl">有效邀请码</div></div>
    <div class="stat-card"><div class="num" style="color:#c62828">${expired}</div><div class="lbl">已过期</div></div>
    <div class="stat-card"><div class="num">${invites.reduce((a,i)=>a+i.uses,0)}</div><div class="lbl">总使用次数</div></div>
  `;
}

function renderInvites() {
  const tbody = document.getElementById('invites-tbody');
  if (!invites.length) {
    tbody.innerHTML = '<tr class="empty-row"><td colspan="7">暂无邀请码</td></tr>';
    return;
  }
  tbody.innerHTML = invites.map(inv => {
    const lineNames = inv.allowedLines && inv.allowedLines.length
      ? inv.allowedLines.map(id => {
          const l = lines.find(x => x.id === id);
          return `<span class="badge badge-blue">${l ? l.label : id}</span>`;
        }).join(' ')
      : '<span class="badge badge-gray">全部</span>';

    const maxStr = (inv.maxUses !== null && inv.maxUses !== undefined) ? inv.maxUses : '不限';

    return `<tr>
      <td><code style="font-size:14px;font-weight:700;letter-spacing:1px;color:#1a237e">${inv.code}</code></td>
      <td>${statusBadge(inv)}</td>
      <td style="font-size:12px">${fmtDate(inv.validFrom)}</td>
      <td style="font-size:12px">${fmtDate(inv.validUntil)}</td>
      <td>${lineNames}</td>
      <td>${inv.uses} / ${maxStr}</td>
      <td>
        <button class="btn btn-danger btn-sm" onclick="deleteInvite('${inv.code}')">删除</button>
      </td>
    </tr>`;
  }).join('');
}

function showAddInvite() {
  document.getElementById('inv-code').value = '';
  document.getElementById('inv-from').value = '';
  document.getElementById('inv-until').value = '';
  document.getElementById('inv-max-uses').value = '';
  // Render line checkboxes
  const grid = document.getElementById('inv-lines-grid');
  if (!lines.length) {
    grid.innerHTML = '<span style="color:#999;font-size:13px">暂无线路，请先添加线路</span>';
  } else {
    grid.innerHTML = lines.map(l => `
      <label class="checkbox-item">
        <input type="checkbox" class="inv-line-cb" value="${l.id}"/>
        ${l.label}
      </label>
    `).join('');
  }
  openModal('modal-invite');
}

async function saveInvite() {
  const code     = document.getElementById('inv-code').value.trim().toUpperCase() || undefined;
  const validFrom  = document.getElementById('inv-from').value
    ? new Date(document.getElementById('inv-from').value).toISOString() : null;
  const validUntil = document.getElementById('inv-until').value
    ? new Date(document.getElementById('inv-until').value).toISOString() : null;
  const maxUsesVal = document.getElementById('inv-max-uses').value;
  const maxUses    = maxUsesVal !== '' ? Number(maxUsesVal) : null;
  const allowedLines = Array.from(document.querySelectorAll('.inv-line-cb:checked')).map(cb => cb.value);

  try {
    const inv = await api('POST', '/api/invites', {
      code, validFrom, validUntil, allowedLines, maxUses
    });
    toast(`邀请码 ${inv.code} 已创建`);
    closeModal('modal-invite');
    await loadInvites();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function deleteInvite(code) {
  if (!confirm(`确定删除邀请码「${code}」？`)) return;
  try {
    await api('DELETE', `/api/invites/${code}`);
    toast('已删除');
    await loadInvites();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ─── Settings ─────────────────────────────────────────────────────────────────
async function loadSettings() {
  settings = await fetch('/api/settings').then(r => r.json());
  document.getElementById('auto-polling-toggle').checked = !!settings.autoPolling;
  document.getElementById('polling-label').textContent =
    settings.autoPolling ? '自动轮询已开启' : '自动轮询已关闭';
  if (settings.serverURL) {
    document.getElementById('settings-url').value = settings.serverURL;
  }
}

function onLineSelectChange() {
  const id = document.getElementById('settings-line-select').value;
  if (id) {
    const line = lines.find(l => l.id === id);
    if (line) document.getElementById('settings-url').value = line.url;
  }
}

async function saveAutoPolling() {
  const val = document.getElementById('auto-polling-toggle').checked;
  document.getElementById('polling-label').textContent =
    val ? '自动轮询已开启' : '自动轮询已关闭';
  try {
    await api('POST', '/api/settings', { autoPolling: val });
    toast(val ? '已开启自动轮询' : '已关闭自动轮询');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function saveSettings() {
  const lineId    = document.getElementById('settings-line-select').value || undefined;
  const serverURL = lineId ? undefined : document.getElementById('settings-url').value.trim();
  try {
    settings = await api('POST', '/api/settings', { lineId, serverURL });
    toast('设置已保存');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function changePassword() {
  const np = document.getElementById('new-pw').value;
  const cp = document.getElementById('confirm-pw').value;
  if (!np) { toast('请输入新密码', 'error'); return; }
  if (np !== cp) { toast('两次密码不一致', 'error'); return; }
  try {
    await api('POST', '/api/admin/change-password', { newPassword: np });
    toast('密码已修改，下次登录生效');
    document.getElementById('new-pw').value = '';
    document.getElementById('confirm-pw').value = '';
  } catch (err) {
    toast(err.message, 'error');
  }
}

function showChangePassword() {
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  document.querySelector('[data-tab="settings"]').classList.add('active');
  document.getElementById('panel-settings').classList.add('active');
  document.getElementById('new-pw').focus();
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────
(async () => {
  if (TOKEN && await checkAuth()) {
    document.getElementById('login-overlay').style.display = 'none';
    document.getElementById('app').style.display = '';
    initApp();
  }
})();
