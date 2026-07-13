'use strict';
// ═══════════════════════════════════════════════════════════════
//  YEVON POS — Web Adapter v1.0
//  Replaces window.electronAPI with web equivalents
//  localStorage (namespaced) + QZ Tray + Firebase Firestore sync
// ═══════════════════════════════════════════════════════════════

(function () {

  // ── 1. Session guard — login නැතිව POS load වෙන්න බෑ ──
  const shopId   = sessionStorage.getItem('yevon_shop_id')   || '';
  const shopName = sessionStorage.getItem('yevon_shop_name') || '';
  const userUid  = sessionStorage.getItem('yevon_uid')       || '';

  if (!shopId) {
    location.replace('index.html');
    return; // stop adapter init
  }

  // ── 2. Expose web identity flags ──
  window._isElectron = false;
  window._isWebPOS   = true;
  window._shopId     = shopId;
  window._shopName   = shopName;

  // ── 3. localStorage key prefixer (isolation per shop) ──
  const PFX = shopId + '_';
  function _k(key) { return PFX + key; }

  // ── 4. Firestore background sync ──
  let _db = null;

  function _initDb() {
    try {
      if (typeof firebase !== 'undefined' && firebase.app) {
        _db = firebase.firestore();
      }
    } catch (e) { console.warn('[WebAdapter] Firestore init:', e.message); }
  }

  // Non-blocking background sync to Firestore
  function _syncSet(key, value) {
    if (!_db) return;
    _db.collection('shops').doc(shopId)
       .collection('data').doc(key.replace(/\//g, '__'))
       .set({ value, updatedAt: Date.now() })
       .catch(() => {}); // silent fail — localStorage is the source of truth
  }

  function _syncDel(key) {
    if (!_db) return;
    _db.collection('shops').doc(shopId)
       .collection('data').doc(key.replace(/\//g, '__'))
       .delete()
       .catch(() => {});
  }

  // ── 5. QZ Tray helpers ──
  let _qzReady = false;

  async function _qzConnect() {
    if (_qzReady) return true;
    if (typeof qz === 'undefined') {
      console.warn('[QZ] qz-tray.js not loaded');
      return false;
    }
    try {
      // Allow unsigned connection (local shop environment)
      qz.security.setCertificatePromise(resolve => resolve(''));
      qz.security.setSignatureAlgorithm('SHA512');
      qz.security.setSignaturePromise(() => Promise.resolve(''));
      if (!qz.websocket.isActive()) {
        await qz.websocket.connect({ retries: 1, delay: 500 });
      }
      _qzReady = true;
      console.info('[QZ] Connected ✅');
      return true;
    } catch (e) {
      console.warn('[QZ] Connect failed:', e.message);
      return false;
    }
  }

  // Convert byte array → string for QZ raw print
  function _bytesToStr(bytes) {
    return Array.from(bytes).map(b => String.fromCharCode(b)).join('');
  }

  async function _qzRawPrint(printerNameOrHost, bytes, isLan = false, port = 9100) {
    const ok = await _qzConnect();
    if (!ok) {
      // Fallback alert
      if (confirm('QZ Tray running නෑ!\nQZ Tray install කරලා start කරන්නද?\n\nOK — Download page open කරනවා')) {
        window.open('https://qz.io/download/', '_blank');
      }
      return { ok: false, error: 'QZ Tray not running' };
    }
    try {
      const config = isLan
        ? qz.configs.create({ host: printerNameOrHost, port })
        : qz.configs.create(printerNameOrHost);
      const data = [{ type: 'raw', format: 'command', data: _bytesToStr(bytes) }];
      await qz.print(config, data);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  async function _qzGetPrinters() {
    const ok = await _qzConnect();
    if (!ok) return [];
    try {
      const result = await qz.printers.find();
      const list = Array.isArray(result) ? result : [result];
      return list.filter(Boolean).map(name => ({ name, isDefault: false, status: 'Ready' }));
    } catch (e) { return []; }
  }

  // ── 6. silentPrint — HTML → popup print (A4 / reports) ──
  function _silentPrint(htmlContent) {
    const w = window.open('', '_blank', 'width=900,height=700');
    if (!w) { alert('Popup blocked! Browser popup allow කරන්න.'); return { ok: false }; }
    w.document.open();
    w.document.write(htmlContent);
    w.document.close();
    w.onload = () => { w.focus(); w.print(); };
    return { ok: true };
  }

  // ── 7. Complete window.electronAPI shim ──
  window.electronAPI = {

    // ════════ SQLite → localStorage (namespaced) ════════
    dbGet: (key) => {
      return localStorage.getItem(_k(key));
    },
    dbSet: (key, value) => {
      try {
        localStorage.setItem(_k(key), value);
        _syncSet(key, value);
        return true;
      } catch (e) {
        console.error('[dbSet]', e);
        return false;
      }
    },
    dbDelete: (key) => {
      localStorage.removeItem(_k(key));
      _syncDel(key);
      return true;
    },
    dbExportAll: () => {
      const result = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(PFX)) {
          result[k.slice(PFX.length)] = localStorage.getItem(k);
        }
      }
      return result;
    },
    dbGetAllKeys: async () => {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(PFX)) keys.push(k.slice(PFX.length));
      }
      return keys;
    },
    dbImportBulk: async (payload) => {
      for (const [key, value] of Object.entries(payload || {})) {
        localStorage.setItem(_k(key), value);
      }
      return { ok: true };
    },

    // ════════ Printing — QZ Tray ════════
    getSystemPrinters: async () => _qzGetPrinters(),
    getPrinters:       async () => _qzGetPrinters(),

    winRawPrint:  async (printerName, bytes) => _qzRawPrint(printerName, bytes),
    usbPrint:     async (_vid, _pid, bytes)  => {
      // USB by name — use first available printer
      const printers = await _qzGetPrinters();
      if (!printers.length) return { ok: false, error: 'No printer found' };
      return _qzRawPrint(printers[0].name, bytes);
    },
    lanPrint: async (ip, port, bytes) => _qzRawPrint(ip, bytes, true, port || 9100),

    winDrawerKick: async (printerName) => _qzRawPrint(printerName, [0x1B,0x70,0x00,0x19,0xFA]),
    usbDrawerKick: async ()            => {
      const p = await _qzGetPrinters();
      if (!p.length) return;
      return _qzRawPrint(p[0].name, [0x1B,0x70,0x00,0x19,0xFA]);
    },
    drawerKick: async (ip, port) => _qzRawPrint(ip, [0x1B,0x70,0x00,0x19,0xFA], true, port || 9100),

    silentPrint: async (htmlContent) => _silentPrint(htmlContent),
    printWithDialog: async (html)    => _silentPrint(html),
    printReceipt: async ()           => ({ ok: false }), // canvas-based — web unsupported

    // ════════ License — web bypass (Firebase Auth = gate) ════════
    saveLicense: async (licJson) => {
      localStorage.setItem(_k('yevon_license'), licJson);
      return { ok: true };
    },
    loadLicense: async () => ({
      ok: true,
      data: localStorage.getItem(_k('yevon_license')),
    }),

    // ════════ Backup ════════
    saveDailyBackup: async (payload) => {
      if (!_db) return { ok: false, error: 'Firestore not ready' };
      try {
        const date = payload.date || new Date().toISOString().split('T')[0];
        await _db.collection('shops').doc(shopId)
                 .collection('backups').doc(date)
                 .set({ data: payload.data, filename: payload.filename, savedAt: Date.now() });
        return { ok: true };
      } catch (e) { return { ok: false, error: e.message }; }
    },
    askBackupAfterSale: async () => ({ saved: false }), // silent — Firestore syncs

    // ════════ Drive — replaced by Firestore ════════
    driveStatus:      async () => ({ connected: !!_db, lastBackupTime: null }),
    driveStartAuth:   async () => '',
    driveCompleteAuth: async () => ({ ok: false }),
    driveDisconnect:  async () => ({ ok: false }),
    driveBackupNow:   async () => ({ ok: false }),
    driveRestore:     async () => ({ ok: false }),
    driveCheckNewer:  async () => ({ ok: false }),

    // ════════ Stubs — Electron-only features ════════
    usbScan:          async () => [],
    scanPrinterIP:    async () => null,
    onPrinterIPFound:   ()     => {},
    onUSBPrintersFound: ()     => {},
    getAppPath:       async () => '',
    getComPorts:      async () => [],
    selectDataFolder: async () => null,
    getDataFolder:    async () => null,
    saveDataSnapshot: async () => ({ ok: false }),
    loadAllTransactions: async () => [],
    loadDataSnapshot: async () => null,
    listDataFiles:    async () => [],
    saveFile:         async () => ({ ok: false }),
    savePDF:          async () => ({ ok: false }),
    openPayhere:      async () => ({ status: 'cancel' }),
    onBeforeQuit:           ()  => {},
  };

  // ── 8. Init Firestore after Firebase SDK loads ──
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _initDb);
  } else {
    _initDb();
  }

  // ── 9. QZ Tray printer setup override for web mode ──
  document.addEventListener('DOMContentLoaded', () => {
    // Override loadWinPrinters + loadKitchenWinPrinters for web/QZ Tray
    window._qzOverridePrinters = async function(selId, statusId, saveKey) {
      const statusEl = document.getElementById(statusId);
      const sel      = document.getElementById(selId);
      if (statusEl) statusEl.textContent = '⏳ QZ Tray connecting...';

      const ok = await _qzConnect();
      if (!ok) {
        if (statusEl) statusEl.innerHTML =
          '❌ QZ Tray running නෑ — <a href="https://qz.io/download/" target="_blank" style="color:#00d4aa">Download</a>';
        return;
      }

      try {
        const printers = await qz.printers.find();
        const list = (Array.isArray(printers) ? printers : [printers]).filter(Boolean);

        if (!list.length) {
          if (statusEl) statusEl.textContent = '❌ Printers found නෑ';
          return;
        }

        // Populate dropdown
        if (sel) {
          const saved = (_dbGet(saveKey) || '').trim();
          sel.innerHTML = list.map(name =>
            `<option value="${name}" ${name === saved ? 'selected' : ''}>${name}</option>`
          ).join('');

          // Auto-save first if nothing saved
          if (!saved && list[0]) {
            localStorage.setItem(_k(saveKey), list[0]);
            sel.value = list[0];
          }
        }

        const picked = (sel && sel.value) || list[0];
        if (saveKey && picked) localStorage.setItem(_k(saveKey), picked);
        if (statusEl) statusEl.textContent = '✅ ' + picked + ' — QZ Tray Ready';
      } catch (e) {
        if (statusEl) statusEl.textContent = '❌ ' + e.message;
      }
    };

    // Patch loadWinPrinters and loadKitchenWinPrinters after POS script runs
    setTimeout(() => {
      if (window._isWebPOS) {
        window.loadWinPrinters = () =>
          window._qzOverridePrinters('winPrinterSel', 'winPrinterStatus', 'yevon_win_printer');
        window.loadKitchenWinPrinters = () =>
          window._qzOverridePrinters('kitchenPrinterSel', 'kitchenPrinterStatus', 'yevon_kitchen_printer');
      }
    }, 2000);

    // Show shop name in header
    setTimeout(() => {
      const nav = document.querySelector('.nav-header, .sidebar-header, #sidebarHeader');
      if (nav && shopName) {
        const badge = document.createElement('div');
        badge.style.cssText = 'font-size:10px;color:#00d4aa;padding:2px 8px;background:rgba(0,212,170,0.1);border-radius:4px;margin-top:2px;text-align:center;font-weight:700;';
        badge.textContent = '🏪 ' + shopName;
        nav.appendChild(badge);
      }
    }, 500);
  });

  console.info('[WebAdapter] Ready — Shop:', shopId, '| User:', userUid);

})();
