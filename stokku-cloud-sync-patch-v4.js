// StokKu Cloud Sync Patch v4 (Supabase Realtime + Accounts Sync + Auth Login Bridge + Delete Sync)
(function () {
  const CLOUD_CONFIG_KEY = 'stokku_cloud_config_v1';
  let supabaseClient = null;
  let cloudChannel = null;
  let cloudSyncTimer = null;
  let isApplyingRemote = false;
  let authHooksBound = false;

  function writeLocalStateOnly() {
    if (typeof STORAGE_KEY !== 'undefined' && typeof state !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    }
  }

  function loadCloudConfig() {
    try {
      const raw = localStorage.getItem(CLOUD_CONFIG_KEY);
      if (!raw) return { enabled: false, url: '', key: '', workspace: 'default' };
      const p = JSON.parse(raw);
      return {
        enabled: Boolean(p.enabled),
        url: String(p.url || '').trim(),
        key: String(p.key || '').trim(),
        workspace: String(p.workspace || 'default').trim() || 'default'
      };
    } catch {
      return { enabled: false, url: '', key: '', workspace: 'default' };
    }
  }

  function saveCloudConfig(cfg) {
    localStorage.setItem(CLOUD_CONFIG_KEY, JSON.stringify(cfg));
  }

  function setCloudStatus(text, tone = 'muted') {
    const el = document.getElementById('cloudSyncStatusText');
    if (!el) return;
    el.textContent = text;
    el.className = 'text-[11px] font-bold truncate ' + (
      tone === 'ok' ? 'text-emerald-700' : tone === 'err' ? 'text-rose-600' : 'text-slate-600'
    );
  }

  function normalizeAccounts(raw) {
    const defAdmin = (typeof DEFAULT_AUTH_ACCOUNTS !== 'undefined' && DEFAULT_AUTH_ACCOUNTS.admin)
      ? DEFAULT_AUTH_ACCOUNTS.admin
      : { role: 'admin', username: 'admin', pin: '1234', label: 'Admin' };

    const admin = {
      role: 'admin',
      username: String((raw && raw.admin && raw.admin.username) || defAdmin.username).trim().toLowerCase(),
      pin: String((raw && raw.admin && raw.admin.pin) || defAdmin.pin).trim(),
      label: 'Admin'
    };

    const userRaw = raw && raw.user;
    const user = (userRaw && userRaw.username && userRaw.pin) ? {
      role: 'user',
      username: String(userRaw.username).trim().toLowerCase(),
      pin: String(userRaw.pin).trim(),
      label: 'User Biasa'
    } : null;

    return { admin, user };
  }

  function applyAccountsToApp(nextAccounts) {
    const normalized = normalizeAccounts(nextAccounts);
    window.__STOKKU_CLOUD_ACCOUNTS__ = normalized;
    window.AUTH_ACCOUNTS = normalized;

    try {
      if (typeof AUTH_ACCOUNTS !== 'undefined') {
        AUTH_ACCOUNTS = normalized;
      }
    } catch (_) {}

    if (typeof saveAuthAccounts === 'function') {
      try { saveAuthAccounts(normalized); } catch (_) {}
    }

    if (typeof renderAccountSettings === 'function') {
      try { renderAccountSettings(); } catch (_) {}
    }

    if (typeof selectedAuthRole !== 'undefined' && selectedAuthRole === 'user' && typeof setAuthTab === 'function') {
      try { setAuthTab('user'); } catch (_) {}
    }
  }

  function getActiveAccounts() {
    if (window.__STOKKU_CLOUD_ACCOUNTS__) return normalizeAccounts(window.__STOKKU_CLOUD_ACCOUNTS__);
    try {
      if (typeof AUTH_ACCOUNTS !== 'undefined' && AUTH_ACCOUNTS) {
        return normalizeAccounts(AUTH_ACCOUNTS);
      }
    } catch (_) {}
    return normalizeAccounts(window.AUTH_ACCOUNTS || {});
  }

  function bindAuthLoginBridge() {
    if (authHooksBound) return;
    authHooksBound = true;

    const authForm = document.getElementById('authForm');
    if (authForm) {
      authForm.addEventListener('submit', async function (e) {
        const cfg = loadCloudConfig();
        if (!cfg.enabled) return;

        // Pastikan akun terbaru dari cloud sudah ditarik sebelum validasi login
        if (!supabaseClient && cfg.url && cfg.key && window.supabase?.createClient) {
          supabaseClient = window.supabase.createClient(cfg.url, cfg.key);
        }
        if (supabaseClient) {
          await pullAccountsFromCloud(cfg);
          const acc = getActiveAccounts();
          const roleEl = document.getElementById('authRole');
          const userEl = document.getElementById('authUsername');
          const pinEl = document.getElementById('authPin');
          const role = (roleEl && roleEl.value) || (typeof selectedAuthRole !== 'undefined' ? selectedAuthRole : 'user');
          const u = String((userEl && userEl.value) || '').trim().toLowerCase();
          const p = String((pinEl && pinEl.value) || '').trim();

          const target = role === 'admin' ? acc.admin : acc.user;
          if (role === 'user' && !target) {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (typeof showToast === 'function') {
              showToast('Akun User Biasa belum ada di Cloud. Buat dulu di HP Admin.', 'warn');
            }
            return;
          }
          if (target && (u !== target.username || p !== target.pin)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (typeof showToast === 'function') {
              showToast('Username atau PIN salah (cek sinkronisasi cloud).', 'err');
            }
          }
        }
      }, true);
    }

    // Saat pindah ke tab User Biasa di layar login, tarik akun terbaru dari cloud
    document.querySelectorAll('[data-auth-role="user"], #authTabUser, button').forEach(btn => {
      const txt = (btn.textContent || '').toLowerCase();
      if (txt.includes('user biasa') || btn.id === 'authTabUser' || btn.dataset?.authRole === 'user') {
        btn.addEventListener('click', () => {
          const cfg = loadCloudConfig();
          if (!cfg.enabled) return;
          if (!supabaseClient && cfg.url && cfg.key && window.supabase?.createClient) {
            supabaseClient = window.supabase.createClient(cfg.url, cfg.key);
          }
          pullAccountsFromCloud(cfg);
        });
      }
    });
  }

  function mapItemToCloud(it, workspace) {
    return {
      id: it.id,
      workspace_id: workspace,
      name: it.name,
      category: it.category || '',
      pack_size: Number(it.packSize || 0),
      opening_pcs: Number(it.openingPcs || 0),
      in_pcs: Number(it.inPcs || 0),
      out_pcs: Number(it.outPcs || 0),
      created_at: Number(it.createdAt || Date.now()),
      updated_at: Number(it.updatedAt || Date.now())
    };
  }

  function mapItemFromCloud(row) {
    return {
      id: row.id,
      name: row.name,
      category: row.category || '',
      packSize: Number(row.pack_size || 0),
      openingPcs: Number(row.opening_pcs || 0),
      inPcs: Number(row.in_pcs || 0),
      outPcs: Number(row.out_pcs || 0),
      createdAt: Number(row.created_at || Date.now()),
      updatedAt: Number(row.updated_at || Date.now())
    };
  }

  function mapHistoryToCloud(h, workspace) {
    return {
      id: h.id,
      workspace_id: workspace,
      type: h.type,
      summary_date: h.summaryDate || null,
      item_id: h.itemId || null,
      item_name: h.itemName || '',
      delta_pcs: Number(h.deltaPcs || 0),
      balance_pcs: Number(h.balancePcs || 0),
      pack_size: Number(h.packSize || 0),
      note: h.note || '',
      timestamp: Number(h.timestamp || Date.now())
    };
  }

  function mapHistoryFromCloud(row) {
    return {
      id: row.id,
      type: row.type,
      summaryDate: row.summary_date || undefined,
      itemId: row.item_id || undefined,
      itemName: row.item_name || '',
      deltaPcs: Number(row.delta_pcs || 0),
      balancePcs: Number(row.balance_pcs || 0),
      packSize: Number(row.pack_size || 0),
      note: row.note || '',
      timestamp: Number(row.timestamp || Date.now())
    };
  }

  async function deleteItemFromCloud(itemId) {
    const cfg = loadCloudConfig();
    if (!supabaseClient || !cfg.enabled || !itemId) return;
    try {
      const { error } = await supabaseClient
        .from('stokku_items')
        .delete()
        .eq('workspace_id', cfg.workspace)
        .eq('id', itemId);
      if (error) throw error;
    } catch (err) {
      console.error('Cloud delete item error:', err);
      setCloudStatus('Gagal hapus di cloud', 'err');
    }
  }

  async function clearHistoryInCloud() {
    const cfg = loadCloudConfig();
    if (!supabaseClient || !cfg.enabled) return;
    try {
      const { error } = await supabaseClient
        .from('stokku_history')
        .delete()
        .eq('workspace_id', cfg.workspace);
      if (error) throw error;
    } catch (err) {
      console.error('Cloud clear history error:', err);
      setCloudStatus('Gagal hapus riwayat cloud', 'err');
    }
  }

  async function pushAccountsToCloud(cfg) {
    if (!supabaseClient || !cfg.enabled) return;
    const acc = getActiveAccounts();
    try {
      const row = {
        workspace_id: cfg.workspace,
        admin_username: acc.admin.username,
        admin_pin: acc.admin.pin,
        user_username: acc.user ? acc.user.username : null,
        user_pin: acc.user ? acc.user.pin : null,
        updated_at: Date.now()
      };
      const { error } = await supabaseClient
        .from('stokku_accounts')
        .upsert(row, { onConflict: 'workspace_id' });
      if (error) throw error;
    } catch (err) {
      console.error('Cloud accounts push error:', err);
    }
  }

  async function pullAccountsFromCloud(cfg) {
    if (!supabaseClient || !cfg.enabled) return;
    try {
      const { data, error } = await supabaseClient
        .from('stokku_accounts')
        .select('*')
        .eq('workspace_id', cfg.workspace)
        .maybeSingle();
      if (error) throw error;
      if (!data) {
        await pushAccountsToCloud(cfg);
        return;
      }
      const nextAccounts = {
        admin: {
          role: 'admin',
          username: String(data.admin_username || 'admin').trim().toLowerCase(),
          pin: String(data.admin_pin || '1234').trim(),
          label: 'Admin'
        },
        user: (data.user_username && data.user_pin) ? {
          role: 'user',
          username: String(data.user_username).trim().toLowerCase(),
          pin: String(data.user_pin).trim(),
          label: 'User Biasa'
        } : null
      };
      applyAccountsToApp(nextAccounts);
    } catch (err) {
      console.error('Cloud accounts pull error:', err);
    }
  }

  async function pushLocalToCloud(cfg) {
    if (!supabaseClient || !cfg.enabled) return;
    try {
      setCloudStatus('Mengirim...', 'muted');
      if (typeof state !== 'undefined' && Array.isArray(state.items) && state.items.length > 0) {
        const rows = state.items.map(it => mapItemToCloud(it, cfg.workspace));
        const { error } = await supabaseClient.from('stokku_items').upsert(rows, { onConflict: 'id' });
        if (error) throw error;
      }
      if (typeof state !== 'undefined' && Array.isArray(state.history) && state.history.length > 0) {
        const hRows = state.history.slice(0, 300).map(h => mapHistoryToCloud(h, cfg.workspace));
        const { error } = await supabaseClient.from('stokku_history').upsert(hRows, { onConflict: 'id' });
        if (error) throw error;
      }
      await pushAccountsToCloud(cfg);
      setCloudStatus('Terhubung (Realtime)', 'ok');
    } catch (err) {
      console.error('Cloud push error:', err);
      setCloudStatus('Gagal kirim (offline)', 'err');
    }
  }

  async function pullCloudToLocal(cfg) {
    if (!supabaseClient || !cfg.enabled) return;
    try {
      setCloudStatus('Menarik data...', 'muted');
      const [itemsRes, histRes] = await Promise.all([
        supabaseClient.from('stokku_items').select('*').eq('workspace_id', cfg.workspace),
        supabaseClient.from('stokku_history').select('*').eq('workspace_id', cfg.workspace).order('timestamp', { ascending: false }).limit(300)
      ]);
      if (itemsRes.error) throw itemsRes.error;
      if (histRes.error) throw histRes.error;

      await pullAccountsFromCloud(cfg);

      if (typeof state !== 'undefined') {
        isApplyingRemote = true;
        state.items = (itemsRes.data || []).map(mapItemFromCloud);
        state.history = (histRes.data || []).map(mapHistoryFromCloud);
        writeLocalStateOnly();
        if (typeof syncCategoryDatalist === 'function') syncCategoryDatalist();
        if (typeof renderHome === 'function') renderHome();
        if (typeof activeTab !== 'undefined') {
          if (activeTab === 'items' && typeof renderItemsMaster === 'function') renderItemsMaster();
          if (activeTab === 'stock' && typeof renderStockCards === 'function') renderStockCards();
          if (activeTab === 'history' && typeof renderHistory === 'function') renderHistory();
        }
        isApplyingRemote = false;
      }

      setCloudStatus('Terhubung (Realtime)', 'ok');
    } catch (err) {
      isApplyingRemote = false;
      console.error('Cloud pull error:', err);
      setCloudStatus('Error koneksi', 'err');
    }
  }

  window.scheduleCloudPush = function () {
    if (isApplyingRemote) return;
    const cfg = loadCloudConfig();
    if (!cfg.enabled || !supabaseClient) return;
    clearTimeout(cloudSyncTimer);
    cloudSyncTimer = setTimeout(() => pushLocalToCloud(cfg), 450);
  };

  async function initCloudSync() {
    const cfg = loadCloudConfig();
    const enabledEl = document.getElementById('cloudSyncEnabled');
    const urlEl = document.getElementById('cloudSupabaseUrl');
    const keyEl = document.getElementById('cloudSupabaseKey');
    const wsEl = document.getElementById('cloudWorkspaceId');
    if (enabledEl) enabledEl.checked = cfg.enabled;
    if (urlEl) urlEl.value = cfg.url;
    if (keyEl) keyEl.value = cfg.key;
    if (wsEl) wsEl.value = cfg.workspace;

    if (cloudChannel && supabaseClient) {
      try { await supabaseClient.removeChannel(cloudChannel); } catch {}
      cloudChannel = null;
    }
    supabaseClient = null;

    if (!cfg.enabled || !cfg.url || !cfg.key || !window.supabase?.createClient) {
      setCloudStatus('Lokal saja', 'muted');
      return;
    }

    supabaseClient = window.supabase.createClient(cfg.url, cfg.key);
    await pullCloudToLocal(cfg);

    cloudChannel = supabaseClient
      .channel(`stokku-${cfg.workspace}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stokku_items', filter: `workspace_id=eq.${cfg.workspace}` }, () => {
        clearTimeout(cloudSyncTimer);
        cloudSyncTimer = setTimeout(() => pullCloudToLocal(cfg), 250);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stokku_history', filter: `workspace_id=eq.${cfg.workspace}` }, () => {
        clearTimeout(cloudSyncTimer);
        cloudSyncTimer = setTimeout(() => pullCloudToLocal(cfg), 250);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stokku_accounts', filter: `workspace_id=eq.${cfg.workspace}` }, () => {
        clearTimeout(cloudSyncTimer);
        cloudSyncTimer = setTimeout(() => pullAccountsFromCloud(cfg), 250);
      })
      .subscribe(status => {
        if (status === 'SUBSCRIBED') setCloudStatus('Terhubung (Realtime)', 'ok');
      });
  }

  function bindCloudHooks() {
    bindAuthLoginBridge();
    if (window.__stokkuCloudHooksBound) return;
    window.__stokkuCloudHooksBound = true;

    const origDeleteItem = window.deleteItem;
    if (typeof origDeleteItem === 'function') {
      window.deleteItem = function (itemId) {
        origDeleteItem(itemId);
        deleteItemFromCloud(itemId);
      };
    }

    document.getElementById('btnConfirmClearHistory')?.addEventListener('click', () => {
      clearHistoryInCloud();
    });

    document.getElementById('accountForm')?.addEventListener('submit', () => {
      setTimeout(() => pushAccountsToCloud(loadCloudConfig()), 250);
    });

    document.getElementById('btnSaveCloudConfig')?.addEventListener('click', async () => {
      if (typeof requireAdmin === 'function' && !requireAdmin('Pengaturan Cloud Sync')) return;
      const cfg = {
        enabled: Boolean(document.getElementById('cloudSyncEnabled')?.checked),
        url: (document.getElementById('cloudSupabaseUrl')?.value || '').trim(),
        key: (document.getElementById('cloudSupabaseKey')?.value || '').trim(),
        workspace: (document.getElementById('cloudWorkspaceId')?.value || 'default').trim() || 'default'
      };
      saveCloudConfig(cfg);
      await initCloudSync();
      if (typeof showToast === 'function') {
        showToast(cfg.enabled ? 'Cloud Sync diaktifkan.' : 'Cloud Sync dimatikan.');
      }
    });

    const syncNowHandler = async () => {
      const cfg = loadCloudConfig();
      if (!cfg.enabled) {
        if (typeof showToast === 'function') showToast('Aktifkan Cloud Sync dulu di menu Backup.', 'warn');
        return;
      }
      await pullCloudToLocal(cfg);
      if (typeof showToast === 'function') showToast('Sinkronisasi cloud selesai.');
    };

    document.getElementById('btnForceCloudSync')?.addEventListener('click', syncNowHandler);
    document.getElementById('btnMenuSyncNow')?.addEventListener('click', () => {
      if (typeof closeHeaderMenu === 'function') closeHeaderMenu();
      syncNowHandler();
    });

    setTimeout(initCloudSync, 300);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindCloudHooks);
  } else {
    bindCloudHooks();
  }
})();
