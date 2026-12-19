/* Slipstream single-page search and proxy workspace. */
(function () {
  'use strict';
  if (window.__slipstreamBrowserUI) return;
  window.__slipstreamBrowserUI = true;

  function boot() {
    const doc = document;
    let isHome = !!(doc.body && doc.body.dataset.slipstreamHome === 'true');
    let activeURL = '';
    let activeLocalPath = '';
    let activeTitle = '';
    let returnView = null;
    const host = doc.createElement('div');
    host.id = 'slipstream-browser-ui';
    const shadow = host.attachShadow({ mode: 'open' });
    doc.documentElement.appendChild(host);

    const browserStorage = (() => { try { return window.__slBrowserStorage || null; } catch (_) { return null; } })();
    const storage = (() => {
      try { return browserStorage && browserStorage.local || window.localStorage; } catch (_) { return null; }
    })();
    const session = (() => {
      try { return browserStorage && browserStorage.session || window.sessionStorage; } catch (_) { return null; }
    })();
    const STORE = 'sl:browser:data:v1';
    const TAB_KEY = 'sl:browser:tab-id';
    const MAX_TABS = 12;
    const MAX_HISTORY = 150;
    let state = loadState();
    let contextTarget = null;
    let highlighted = null;
    let highlightStyle = '';
    let activePanel = '';
    let suggestions = [];
    let suggestionIndex = -1;

    function loadState() {
      const defaults = { theme: 'system', search: 'duckduckgo', searchConfigured: false,
        proxyEngine: 'slipstream', customSearchEngines: [] };
      try {
        const v = JSON.parse(storage && storage.getItem(STORE) || '{}');
        const settings = Object.assign({}, defaults, v.settings || {});
        // Older builds defaulted to Google without recording a deliberate choice.
        if (!settings.searchConfigured) settings.search = 'duckduckgo';
        if (!Array.isArray(settings.customSearchEngines)) settings.customSearchEngines = [];
        return {
          tabs: Array.isArray(v.tabs) ? v.tabs : [],
          history: Array.isArray(v.history) ? v.history : [],
          bookmarks: Array.isArray(v.bookmarks) ? v.bookmarks : [],
          extensions: Array.isArray(v.extensions) ? v.extensions : [],
          settings
        };
      } catch (_) {
        return { tabs: [], history: [], bookmarks: [], extensions: [], settings: defaults };
      }
    }
    function saveState() {
      try { if (storage) storage.setItem(STORE, JSON.stringify(state)); } catch (_) {}
    }
    function id() { return 'sl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
    function tabId() {
      try {
        let v = session && session.getItem(TAB_KEY);
        if (!v) { v = id(); session && session.setItem(TAB_KEY, v); }
        return v || id();
      } catch (_) { return id(); }
    }
    let currentTabId = tabId();

    function currentURL() { return activeURL; }
    function isProxied() { return !!activeURL; }
    function proxyPath(url) {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol)) throw new Error('Only HTTP and HTTPS destinations are supported.');
      return '/~' + u.protocol + u.host + u.pathname + u.search + u.hash;
    }
    function hostName(url) {
      try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return 'New Tab'; }
    }
    const SEARCH_TEMPLATES = {
      duckduckgo: 'https://duckduckgo.com/?q={searchTerms}',
      google: 'https://www.google.com/search?q={searchTerms}',
      bing: 'https://www.bing.com/search?q={searchTerms}',
      yahoo: 'https://search.yahoo.com/search?p={searchTerms}',
      brave: 'https://search.brave.com/search?q={searchTerms}',
      ecosia: 'https://www.ecosia.org/search?q={searchTerms}',
      startpage: 'https://www.startpage.com/sp/search?query={searchTerms}'
    };
    function searchTemplate() {
      const selected = state.settings.search || 'duckduckgo';
      const custom = (state.settings.customSearchEngines || []).find(item => item.id === selected);
      return custom ? custom.template : (SEARCH_TEMPLATES[selected] || SEARCH_TEMPLATES.duckduckgo);
    }
    function normaliseInput(text) {
      const value = String(text || '').trim();
      if (!value) return '';
      if (/^(?:https?:\/\/)/i.test(value)) return value;
      if (/^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(value)) return 'http://' + value;
      if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/.*)?$/i.test(value) && !/\s/.test(value)) return 'https://' + value;
      return searchTemplate().replace(/\{searchTerms\}/g, encodeURIComponent(value));
    }
    function navigate(value) {
      try {
        const url = normaliseInput(value);
        if (!url) return;
        openProxyURL(url);
      } catch (e) { alert('Slipstream could not open that address: ' + e.message); }
    }
    function setPageRecord() {
      const url = currentURL();
      const record = { id:currentTabId, url:url || location.origin + (activeLocalPath || '/sl/browser'), title:isHome?'New Tab':activeTitle || (activeLocalPath?'Slipstream Settings':hostName(url)), updatedAt:Date.now() };
      state.tabs = state.tabs.filter(t => t.id !== currentTabId);
      state.tabs.unshift(record);
      state.tabs = state.tabs.slice(0, MAX_TABS);
      if (url) {
        state.history = state.history.filter(h => h.url !== url);
        state.history.unshift({ url, title: record.title, visitedAt: Date.now() });
        state.history = state.history.slice(0, MAX_HISTORY);
      }
      saveState();
    }

    const css = [
      ':host{all:initial;color-scheme:light dark;font:13px/1.4 Arial,Helvetica,sans-serif}',
      '*{box-sizing:border-box}',
      '.shell{position:fixed;z-index:2147483000;inset:0 0 auto 0;color:var(--fg);font:13px/1.4 Arial,Helvetica,sans-serif;pointer-events:none}',
      '.chrome{pointer-events:auto;background:var(--bar);border-bottom:1px solid var(--line);box-shadow:0 1px 2px #00000012}',
      '.tabs{height:38px;display:flex;align-items:end;gap:2px;padding:5px 9px 0;background:var(--tabs);overflow:hidden}',
      '.tab{height:32px;min-width:80px;max-width:220px;flex:1;display:flex;align-items:center;gap:8px;padding:0 8px 0 12px;border:0;border-radius:9px 9px 0 0;background:transparent;color:var(--muted);cursor:pointer;white-space:nowrap;overflow:hidden}',
      '.tab.active{background:var(--bar);color:var(--fg);box-shadow:0 -1px 0 var(--line),1px 0 0 var(--line),-1px 0 0 var(--line)}',
      '.favicon{width:16px;height:16px;flex:none;border-radius:5px;background:var(--blue);color:white;display:grid;place-items:center;font-size:10px;font-weight:700}',
      '.tab-title{overflow:hidden;text-overflow:ellipsis;flex:1;text-align:left}',
      '.tab-close{width:21px;height:21px;border:0;border-radius:50%;background:transparent;color:inherit;cursor:pointer;display:grid;place-items:center}',
      '.tab-close:hover{background:var(--hover)}',
      '.tab-close svg{width:12px;height:12px}',
      '.icon{width:34px;height:34px;border:0;background:transparent;border-radius:50%;display:inline-grid;place-items:center;color:var(--muted);cursor:pointer;flex:none}',
      '.icon:hover{background:var(--hover);color:var(--fg)}',
      '.icon:focus-visible,.tab:focus-visible,.item:focus-visible{outline:2px solid var(--blue);outline-offset:1px}',
      'svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}',
      '.add{width:27px;height:27px;margin:0 0 3px 2px}',
      '.toolbar{height:52px;display:flex;align-items:center;padding:0 10px;gap:4px}',
      '.nav{display:flex;align-items:center;gap:1px}',
      '.address-wrap{min-width:120px;flex:1;height:38px;display:flex;align-items:center;gap:9px;padding:0 14px;border:1px solid transparent;border-radius:22px;background:var(--address);transition:.15s}',
      '.address-wrap:focus-within{background:var(--bar);border-color:var(--blue);box-shadow:0 1px 3px #00000013}',
      '.security{color:var(--green);font-size:14px;line-height:1}',
      '.address{width:100%;border:0;outline:0;background:transparent;color:var(--fg);font:14px Arial,sans-serif;min-width:0}',
      '.address::placeholder{color:var(--muted)}',
      '.toolbar-actions{display:flex;align-items:center;gap:2px}',
      '.profile{width:29px;height:29px;border-radius:50%;background:#e8f0fe;color:#174ea6;border:0;font-size:13px;font-weight:bold;cursor:pointer}',
      '.bookmark.on{color:var(--blue)}',
      '.viewer-wrap{position:fixed;inset:90px 0 0;z-index:2;background:var(--page);pointer-events:auto}',
      '.viewer{display:block;width:100%;height:100%;border:0;background:var(--page)}',
      '.home{position:fixed;inset:90px 0 0;overflow:auto;pointer-events:auto;display:flex;align-items:center;flex-direction:column;padding:clamp(70px,15vh,150px) 20px 60px;background:var(--page);color:var(--fg)}',
      '.brand{display:flex;align-items:center;gap:13px;margin:0 0 31px;font-size:clamp(38px,5vw,54px);font-weight:500;letter-spacing:-2px}',
      '.brand-mark{width:54px;height:54px;border-radius:17px;display:grid;place-items:center;background:linear-gradient(145deg,#6ea8ff,#1a73e8);color:#fff;font-size:35px;font-weight:700;letter-spacing:-3px;box-shadow:0 4px 14px #1a73e82e}',
      '.searchbox{width:min(584px,94vw);height:54px;display:flex;align-items:center;gap:13px;padding:0 17px;border:1px solid var(--line);border-radius:28px;background:var(--bar);box-shadow:0 1px 5px #00000014}',
      '.searchbox:hover,.searchbox:focus-within{box-shadow:0 2px 9px #0000001f;border-color:transparent}',
      '.searchbox svg{color:var(--muted);flex:none}',
      '.search-main{width:100%;border:0;outline:0;background:transparent;color:var(--fg);font:16px Arial,sans-serif}',
      '.shortcuts{display:flex;flex-wrap:wrap;justify-content:center;gap:15px;margin-top:34px;max-width:660px}',
      '.shortcut{width:92px;padding:10px 5px;border:0;border-radius:10px;background:transparent;color:var(--fg);cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:9px}',
      '.shortcut:hover{background:var(--hover)}',
      '.shortcut-mark{width:44px;height:44px;border-radius:50%;background:var(--chip);display:grid;place-items:center;color:var(--fg);font-size:18px;font-weight:600}',
      '.shortcut-label{max-width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.home-foot{margin-top:60px;color:var(--muted);font-size:12px}',
      '.panel{pointer-events:auto;position:fixed;right:14px;top:100px;width:min(430px,calc(100vw - 28px));max-height:calc(100vh - 120px);overflow:auto;border:1px solid var(--line);border-radius:16px;background:var(--panel);box-shadow:0 8px 32px #00000025;color:var(--fg);padding:16px;z-index:3}',
      '.panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:13px}',
      '.panel-title{font-size:16px;font-weight:600}',
      '.panel-close{width:30px;height:30px}',
      '.muted{color:var(--muted)}',
      '.row{display:flex;align-items:center;gap:9px}',
      '.list{display:flex;flex-direction:column;gap:5px}',
      '.item{width:100%;text-align:left;display:flex;align-items:center;gap:10px;padding:10px;border:0;border-radius:9px;background:transparent;color:var(--fg);cursor:pointer}',
      '.item:hover{background:var(--hover)}',
      '.item-main{flex:1;min-width:0}',
      '.item-title{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.item-sub{color:var(--muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pill{font-size:11px;border-radius:20px;padding:3px 8px;background:var(--chip);color:var(--muted)}',
      '.field{display:flex;flex-direction:column;gap:5px;margin:10px 0}',
      '.field label{font-size:12px;color:var(--muted)}',
      '.field input,.field textarea,.field select{width:100%;border:1px solid var(--line);border-radius:8px;padding:9px;background:var(--address);color:var(--fg);font:13px Arial,sans-serif;outline:0}',
      '.field textarea{min-height:90px;resize:vertical;font:12px/1.45 Consolas,monospace}',
      '.primary{border:0;border-radius:8px;background:var(--blue);color:white;padding:9px 14px;cursor:pointer;font-weight:600}',
      '.secondary{border:1px solid var(--line);border-radius:8px;background:var(--bar);color:var(--fg);padding:8px 12px;cursor:pointer}',
      '.danger{color:#d93025}',
      '.context{pointer-events:auto;position:fixed;z-index:10;min-width:210px;padding:6px;border:1px solid var(--line);border-radius:9px;background:var(--panel);box-shadow:0 4px 18px #00000030;color:var(--fg)}',
      '.context button{width:100%;display:flex;justify-content:space-between;gap:20px;padding:9px 11px;border:0;border-radius:6px;background:transparent;color:inherit;text-align:left;cursor:pointer;font:13px Arial,sans-serif}',
      '.context button:hover{background:var(--hover)}',
      '.context hr{border:0;border-top:1px solid var(--line);margin:4px 5px}',
      '.source{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--address);padding:12px;border-radius:9px;max-height:65vh;overflow:auto;font:12px/1.5 Consolas,monospace}',
      '.tree{font:12px/1.7 Consolas,monospace;max-height:42vh;overflow:auto;background:var(--address);border-radius:8px;padding:8px}',
      '.tree-node{display:block;width:100%;text-align:left;padding:2px 5px;border:0;background:transparent;color:var(--fg);cursor:pointer;font:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.tree-node:hover,.tree-node.selected{background:var(--hover);color:var(--blue)}',
      '.attrs{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.5 Consolas,monospace;background:var(--address);border-radius:8px;padding:9px}',
      '.suggestions{pointer-events:auto;position:absolute;top:92px;left:clamp(115px,18vw,250px);right:clamp(120px,15vw,230px);background:var(--panel);border:1px solid var(--line);border-radius:0 0 16px 16px;padding:6px;box-shadow:0 5px 12px #00000020;z-index:8}',
      '.suggestion{display:flex;gap:10px;padding:9px;border-radius:8px;cursor:pointer;overflow:hidden}',
      '.suggestion:hover,.suggestion.active{background:var(--hover)}',
      '.suggestion span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.hidden{display:none!important}',
      '@media(max-width:650px){.tabs{height:36px}.tab{min-width:70px;padding:0 6px}.toolbar{height:49px;padding:0 5px}.toolbar .optional{display:none}.address-wrap{height:36px}.home{padding-top:90px}.brand{font-size:40px}.brand-mark{width:47px;height:47px}.suggestions{left:8px;right:8px;top:86px}}'
    ].join('\n');

    const template = '<style id="sl-style"></style>' +
      '<div class="shell"><div class="chrome">' +
      '<div class="tabs" id="tabs"></div>' +
      '<div class="toolbar"><div class="nav">' +
      '<button class="icon" data-action="back" title="Back" aria-label="Back"><svg viewBox="0 0 24 24"><path d="M19 12H5m7 7-7-7 7-7"/></svg></button>' +
      '<button class="icon" data-action="forward" title="Forward" aria-label="Forward"><svg viewBox="0 0 24 24"><path d="M5 12h14m-7-7 7 7-7 7"/></svg></button>' +
      '<button class="icon" data-action="reload" title="Reload" aria-label="Reload"><svg viewBox="0 0 24 24"><path d="M20 7v5h-5M4.7 9A7.5 7.5 0 0 1 18 6l2 6M4 17v-5h5m10.3-3A7.5 7.5 0 0 1 6 18l-2-6"/></svg></button>' +
      '<button class="icon optional" data-action="home" title="New Tab" aria-label="New Tab"><svg viewBox="0 0 24 24"><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z"/></svg></button>' +
      '</div><div class="address-wrap"><span class="security" id="secure">◈</span><input id="address" class="address" spellcheck="false" autocomplete="off" aria-label="Search or enter address" placeholder="Search Slipstream or enter address"></div>' +
      '<div class="toolbar-actions">' +
      '<button class="icon bookmark" data-action="bookmark" title="Bookmark this page" aria-label="Bookmark"><svg viewBox="0 0 24 24"><path d="M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5V21l-6-4-6 4z"/></svg></button>' +
      '<button class="icon optional" data-action="extensions" title="Extensions" aria-label="Extensions"><svg viewBox="0 0 24 24"><path d="M9 3h3a2.5 2.5 0 1 1 5 0h3v7h-2a2 2 0 1 0 0 4h2v7h-7v-2a2 2 0 1 0-4 0v2H3v-7h2a2 2 0 1 0 0-4H3V3h6z"/></svg></button>' +
      '<button class="profile" data-action="profile" title="Slipstream profile" aria-label="Profile">S</button>' +
      '<button class="icon" data-action="menu" title="More" aria-label="More"><svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/></svg></button>' +
      '</div></div></div>' +
      '<div class="suggestions hidden" id="suggestions"></div>' +
      '<div class="panel hidden" id="panel"></div>' +
      '<div class="context hidden" id="context"></div>' +
      '<div class="viewer-wrap hidden" id="viewer-wrap"><iframe class="viewer" id="viewer" title="Web content" referrerpolicy="strict-origin-when-cross-origin"></iframe></div>' +
      '</div>' +
      '<div class="home hidden" id="home">' +
      '<div class="brand"><span class="brand-mark">S</span><span>Slipstream</span></div>' +
      '<form class="searchbox" id="home-search"><svg viewBox="0 0 24 24"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg><input id="home-input" class="search-main" placeholder="Search the web or enter a URL" autocomplete="off" spellcheck="false"></form>' +
      '<div class="shortcuts" id="shortcuts"></div>' +
      '<div class="home-foot">Search the web through Slipstream</div>' +
      '</div>';
    shadow.innerHTML = template;
    shadow.getElementById('sl-style').textContent = css;
    const $ = id => shadow.getElementById(id);
    const address = $('address');
    const panel = $('panel');
    const context = $('context');
    const suggestionBox = $('suggestions');
    const tabStrip = $('tabs');
    const home = $('home');
    const viewerWrap = $('viewer-wrap');
    const viewer = $('viewer');

    function applyTheme() {
      const dark = state.settings.theme === 'dark' ||
        (state.settings.theme === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      const vars = dark ?
        '--fg:#e8eaed;--muted:#9aa0a6;--bar:#202124;--tabs:#17181a;--page:#202124;--line:#3c4043;--address:#303134;--hover:#3c4043;--panel:#292a2d;--chip:#3c4043;--blue:#8ab4f8;--green:#81c995' :
        '--fg:#202124;--muted:#5f6368;--bar:#fff;--tabs:#dee1e6;--page:#f8f9fa;--line:#dadce0;--address:#f1f3f4;--hover:#f1f3f4;--panel:#fff;--chip:#e8eaed;--blue:#1a73e8;--green:#188038';
      shadow.querySelector('.shell').style.cssText = vars;
      if (home) home.style.cssText = vars;
    }
    function showHome() {
      activeURL=''; activeLocalPath=''; activeTitle=''; returnView=null; isHome=true;
      viewerWrap.classList.add('hidden');
      try { viewer.src='about:blank'; } catch (_) {}
      home.classList.remove('hidden'); closePanel(); hideSuggestions();
      setPageRecord(); renderTabs(); updateAddress(); renderShortcuts();
    }
    function openProxyURL(value) {
      const url=new URL(value);
      if (url.protocol!=='http:' && url.protocol!=='https:') throw new Error('Only HTTP and HTTPS destinations are supported.');
      activeURL=url.href; activeLocalPath=''; activeTitle=hostName(activeURL); returnView=null; isHome=false;
      home.classList.add('hidden'); viewerWrap.classList.remove('hidden');
      const target=proxyPath(activeURL);
      if (viewer.getAttribute('src')!==target) viewer.src=target;
      closePanel(); hideSuggestions(); setPageRecord(); renderTabs(); updateAddress();
    }
    function openLocalPage(path,title,restoring) {
      if (typeof path!=='string' || !path.startsWith('/sl/')) return;
      if (path==='/sl/settings' && !restoring && activeLocalPath!=='/sl/settings')
        returnView={url:activeURL,localPath:activeLocalPath,title:activeTitle,isHome};
      activeURL=''; activeLocalPath=path; activeTitle=title || 'Slipstream Settings'; isHome=false;
      home.classList.add('hidden'); viewerWrap.classList.remove('hidden');
      if (viewer.getAttribute('src')!==path) viewer.src=path;
      closePanel(); hideSuggestions(); setPageRecord(); renderTabs(); updateAddress();
    }
    function closeSettingsView() {
      const previous=returnView; returnView=null;
      if (!previous || previous.isHome) return showHome();
      if (previous.localPath) return openLocalPage(previous.localPath,previous.title,true);
      if (previous.url) return openProxyURL(previous.url);
      showHome();
    }
    function syncViewerState() {
      if (isHome) return;
      if (activeLocalPath) {
        try { activeTitle=viewer.contentDocument.title || activeTitle; } catch (_) {}
      } else {
        try {
          const frameWindow=viewer.contentWindow;
          const decoded=frameWindow.SlipstreamClient && frameWindow.SlipstreamClient.decode(frameWindow.location.pathname,frameWindow.location.search);
          if (decoded) {
            const parsed=new URL(decoded); parsed.hash=frameWindow.location.hash || ''; activeURL=parsed.href;
          }
          activeTitle=viewer.contentDocument.title || hostName(activeURL);
          runExtensions(viewer.contentDocument,activeURL);
        } catch (_) {}
      }
      setPageRecord(); renderTabs(); updateAddress();
    }
    function openNewTab() {
      const nextId=id(); currentTabId=nextId; rememberTabId(nextId);
      state.tabs=state.tabs.filter(t=>t.id!==nextId);
      state.tabs.unshift({id:nextId,url:location.origin+'/sl/browser',title:'New Tab',updatedAt:Date.now()});
      state.tabs=state.tabs.slice(0,MAX_TABS); saveState(); showHome();
    }
    function activateTab(tab,force) {
      if (!tab || !tab.id || (tab.id===currentTabId && !force)) return;
      currentTabId=tab.id; rememberTabId(tab.id); saveState();
      let parsed; try { parsed=new URL(tab.url || '/sl/browser',location.origin); } catch (_) { return; }
      if (parsed.origin===location.origin && (parsed.pathname==='/' || parsed.pathname==='/sl/browser')) showHome();
      else if (parsed.origin===location.origin && parsed.pathname==='/sl/settings') openLocalPage('/sl/settings','Slipstream Settings');
      else openProxyURL(tab.url);
    }
    function closeTab(tab) {
      const index = state.tabs.findIndex(item => item.id === tab.id);
      if (index < 0) return;
      state.tabs = state.tabs.filter(item => item.id !== tab.id);
      saveState();
      if (tab.id !== currentTabId) {
        renderTabs();
        return;
      }
      const next = state.tabs[Math.min(index, state.tabs.length - 1)] || state.tabs[0];
      if (next) activateTab(next);
      else openNewTab();
    }
    function renderTabs() {
      tabStrip.textContent = '';
      const tabs = state.tabs.slice(0, MAX_TABS);
      tabs.forEach(t => {
        const b = doc.createElement('button');
        b.className = 'tab' + (t.id === currentTabId ? ' active' : '');
        b.title = t.title || t.url;
        const mark = doc.createElement('span'); mark.className = 'favicon'; mark.textContent = (t.title || 'S').charAt(0).toUpperCase();
        const label = doc.createElement('span'); label.className = 'tab-title'; label.textContent = t.title || hostName(t.url);
        const close = doc.createElement('span'); close.className = 'tab-close'; close.innerHTML = '<svg viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></svg>';
        close.addEventListener('click', e => {
          e.stopPropagation();
          closeTab(t);
        });
        b.append(mark, label, close);
        b.addEventListener('click', () => activateTab(t));
        tabStrip.appendChild(b);
      });
      const plus = doc.createElement('button');
      plus.className = 'icon add'; plus.title = 'New tab'; plus.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>';
      plus.addEventListener('click', openNewTab);
      tabStrip.appendChild(plus);
    }
    function updateAddress() {
      const u = currentURL();
      address.value=isHome?'':u || activeLocalPath || 'Slipstream';
      $('secure').textContent=u && u.startsWith('https:')?'◈':'ⓘ';
      $('secure').title=u && u.startsWith('https:')?'Secure upstream connection':'Slipstream internal page';
      const saved=!!u && state.bookmarks.some(b=>b.url===u);
      const bookmark=shadow.querySelector('[data-action="bookmark"]');
      bookmark.classList.toggle('on',saved); bookmark.disabled=!u;
    }
    function renderShortcuts() {
      const holder = $('shortcuts');
      if (!holder) return;
      holder.textContent = '';
      const common = [
        { name:'Bookmarks', glyph:'☆', action:()=>showPanel('bookmarks') },
        { name:'History', glyph:'◷', action:()=>showPanel('history') },
        { name:'Extensions', glyph:'◇', action:()=>showPanel('extensions') },
        { name:'Settings', glyph:'⚙', action:()=>openLocalPage('/sl/settings','Slipstream Settings') }
      ];
      state.bookmarks.slice(0,4).forEach(b => common.unshift({ name:hostName(b.url), glyph:hostName(b.url).charAt(0).toUpperCase(), action:()=>navigate(b.url) }));
      common.slice(0,8).forEach(item => {
        const button = doc.createElement('button'); button.className = 'shortcut';
        const mark = doc.createElement('span'); mark.className = 'shortcut-mark'; mark.textContent = item.glyph;
        const label = doc.createElement('span'); label.className = 'shortcut-label'; label.textContent = item.name;
        button.append(mark,label); button.addEventListener('click', item.action); holder.appendChild(button);
      });
    }
    function closePanel() { activePanel = ''; panel.classList.add('hidden'); panel.textContent = ''; if(highlighted){highlighted.style.outline=highlightStyle;highlighted=null;highlightStyle='';} }
    function panelHeader(title) {
      const head = doc.createElement('div'); head.className = 'panel-head';
      const label = doc.createElement('div'); label.className = 'panel-title'; label.textContent = title;
      const close = doc.createElement('button'); close.className = 'icon panel-close'; close.innerHTML = '<svg viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></svg>';
      close.addEventListener('click', closePanel); head.append(label, close); return head;
    }
    function showPanel(type) {
      activePanel = type; context.classList.add('hidden'); suggestionBox.classList.add('hidden');
      panel.classList.remove('hidden'); panel.textContent = '';
      const titles = { menu:'Slipstream menu', history:'History', bookmarks:'Bookmarks', extensions:'Extensions', settings:'Settings', inspect:'Developer tools', source:'View page source', about:'About Slipstream', wasm:'JavaScript & WebAssembly' };
      panel.appendChild(panelHeader(titles[type] || 'Slipstream'));
      if (type === 'menu') renderMenu();
      else if (type === 'history') renderHistory();
      else if (type === 'bookmarks') renderBookmarks();
      else if (type === 'extensions') renderExtensions();
      else if (type === 'settings') renderSettings();
      else if (type === 'inspect') renderInspector();
      else if (type === 'source') renderSource();
      else if (type === 'about') renderAbout();
      else if (type === 'wasm') renderWasm();
    }
    function addListItem(title, sub, action, trailing) {
      const b = doc.createElement('button'); b.className = 'item';
      const main = doc.createElement('span'); main.className = 'item-main';
      const a = doc.createElement('span'); a.className = 'item-title'; a.textContent = title;
      const s = doc.createElement('span'); s.className = 'item-sub'; s.textContent = sub || '';
      main.append(a,s); b.appendChild(main);
      if (trailing) { const t = doc.createElement('span'); t.className='pill';t.textContent=trailing;b.appendChild(t); }
      b.addEventListener('click', action); panel.appendChild(b);
    }
    function renderMenu() {
      [
        ['New tab','Ctrl+T',openNewTab],
        ['History','Ctrl+H',()=>showPanel('history')],
        ['Bookmarks','Ctrl+Shift+O',()=>showPanel('bookmarks')],
        ['Extensions','',()=>showPanel('extensions')],
        ['Developer tools','Ctrl+Shift+I',()=>showPanel('inspect')],
        ['View page source','Ctrl+U',()=>showPanel('source')],
        ['JavaScript & WebAssembly','',()=>showPanel('wasm')],
        ['Settings','',()=>openLocalPage('/sl/settings','Slipstream Settings')],
        ['About Slipstream','',()=>showPanel('about')]
      ].forEach(x=>addListItem(x[0],x[1],x[2]));
    }
    function renderHistory() {
      if (!state.history.length) { addListItem('No history yet','Pages you visit through this Slipstream profile appear here',()=>{}); return; }
      state.history.forEach(h=>addListItem(h.title || hostName(h.url),h.url,()=>navigate(h.url),new Date(h.visitedAt).toLocaleDateString()));
      const clear=doc.createElement('button');clear.className='secondary';clear.textContent='Clear history';clear.addEventListener('click',()=>{state.history=[];saveState();showPanel('history');});panel.appendChild(clear);
    }
    function renderBookmarks() {
      if (!state.bookmarks.length) { addListItem('No bookmarks yet','Use the star beside the address bar to save a page.',()=>{}); return; }
      state.bookmarks.forEach(b=>addListItem(b.title || hostName(b.url),b.url,()=>navigate(b.url)));
    }
    function field(label, value, placeholder, multiline) {
      const wrap=doc.createElement('div');wrap.className='field';
      const l=doc.createElement('label');l.textContent=label;
      const input=doc.createElement(multiline?'textarea':'input');input.value=value||'';input.placeholder=placeholder||'';
      wrap.append(l,input);panel.appendChild(wrap);return input;
    }
    function renderExtensions() {
      const note=doc.createElement('p');note.className='muted';note.textContent='Slipstream app extensions are lightweight, user-installed CSS and JavaScript snippets. They are not Chrome Web Store extensions and are stored in this site’s local browser profile.';panel.appendChild(note);
      state.extensions.forEach(ext=>{
        const row=doc.createElement('div');row.className='item';
        const main=doc.createElement('span');main.className='item-main';
        const title=doc.createElement('span');title.className='item-title';title.textContent=ext.name;
        const sub=doc.createElement('span');sub.className='item-sub';sub.textContent=ext.match || 'All sites';
        main.append(title,sub);row.appendChild(main);
        const toggle=doc.createElement('input');toggle.type='checkbox';toggle.checked=!!ext.enabled;toggle.title='Enable extension';
        toggle.addEventListener('change',()=>{ext.enabled=toggle.checked;saveState();});row.appendChild(toggle);
        const remove=doc.createElement('button');remove.className='secondary';remove.textContent='Remove';remove.addEventListener('click',()=>{state.extensions=state.extensions.filter(x=>x.id!==ext.id);saveState();showPanel('extensions');});row.appendChild(remove);
        panel.appendChild(row);
      });
      const name=field('Extension name','','My extension');
      const match=field('Match hostname (blank = all proxied sites)','','example.com');
      const code=field('JavaScript (optional)','','// Runs on matching pages when enabled.',true);
      const style=field('CSS (optional)','','/* Page styles */',true);
      const add=doc.createElement('button');add.className='primary';add.textContent='Add extension';
      add.addEventListener('click',()=>{
        if(!name.value.trim())return alert('Enter an extension name.');
        state.extensions.push({id:id(),name:name.value.trim(),match:match.value.trim().toLowerCase(),js:code.value,css:style.value,enabled:true});
        saveState();showPanel('extensions');
      });
      panel.appendChild(add);
      const warning=doc.createElement('p');warning.className='muted';warning.textContent='Only install scripts you wrote or trust. Page scripts can see and change page content.';panel.appendChild(warning);
    }
    function renderSettings() { openLocalPage('/sl/settings','Slipstream Settings'); }
    function renderAbout() {
      addListItem('Slipstream','Search and proxy workspace',()=>{});
      addListItem('Rendering engine','Your installed host browser engine',()=>{});
      addListItem('Proxy engine','Slipstream Node.js HTTP(S) and WebSocket proxy',()=>{});
      const note=doc.createElement('p');note.className='muted';note.textContent='This interface does not replace the host browser, its security model, native extensions, or operating-system features.';panel.appendChild(note);
    }
    function renderWasm() {
      const hasWasm=typeof WebAssembly==='object';
      addListItem('JavaScript',typeof window.eval==='function'?'Available in host browser':'Not available',()=>{},'Host browser');
      addListItem('WebAssembly',hasWasm?'Available':'Unavailable',()=>{},'Host browser');
      addListItem('Streaming compilation',hasWasm&&typeof WebAssembly.compileStreaming==='function'?'Available':'Unavailable',()=>{});
      addListItem('Streaming instantiation',hasWasm&&typeof WebAssembly.instantiateStreaming==='function'?'Available':'Unavailable',()=>{});
      addListItem('WebAssembly modules','Binary application/wasm responses pass through the proxy without source rewriting.',()=>{});
      const note=doc.createElement('p');note.className='muted';note.textContent='Experimental WebAssembly proposals are controlled by the installed browser engine and its flags. Slipstream cannot enable features the host browser does not implement.';panel.appendChild(note);
    }
    function renderInspector() {
      const note=doc.createElement('p');note.className='muted';note.textContent='Select an element with the context menu, or click Pick element and then choose an element on the page. This is a lightweight DOM/CSS inspector, not Chromium DevTools.';panel.appendChild(note);
      const pick=doc.createElement('button');pick.className='secondary';pick.textContent='Pick element';pick.addEventListener('click',()=>{closePanel();doc.body.style.cursor='crosshair';const stop=e=>{if(host.contains(e.target))return;e.preventDefault();e.stopPropagation();doc.removeEventListener('click',stop,true);doc.body.style.cursor='';inspectElement(e.target);};doc.addEventListener('click',stop,true);});panel.appendChild(pick);
      const selected=contextTarget && contextTarget.nodeType===1 ? contextTarget : null;
      if(selected) {
        if(highlighted!==selected){if(highlighted)highlighted.style.outline=highlightStyle;highlighted=selected;highlightStyle=selected.style.outline;selected.style.outline='2px solid #1a73e8';}
        const title=doc.createElement('p');title.textContent=elementPath(selected);panel.appendChild(title);
        const attrs=doc.createElement('pre');attrs.className='attrs';
        attrs.textContent=Array.from(selected.attributes||[]).map(a=>a.name+'="'+a.value+'"').join('\\n') || '(no attributes)';
        panel.appendChild(attrs);
        const computed=window.getComputedStyle(selected);
        const keys=['display','position','color','backgroundColor','fontSize','fontFamily','width','height','margin','padding'];
        const styles=doc.createElement('pre');styles.className='attrs';styles.textContent=keys.map(k=>k+': '+computed[k]).join('\\n');panel.appendChild(styles);
        const tree=doc.createElement('div');tree.className='tree';panel.appendChild(tree);
        buildTree(doc.body,tree,0,selected);
      }
    }
    function elementPath(el) {
      const parts=[];let node=el;
      while(node&&node.nodeType===1&&parts.length<5){let x=node.tagName.toLowerCase();if(node.id)x+='#'+node.id;else if(node.classList&&node.classList.length)x+='.'+Array.from(node.classList).slice(0,2).join('.');parts.unshift(x);node=node.parentElement;}
      return parts.join(' > ');
    }
    function buildTree(node,holder,depth,target) {
      if(!node||depth>4||holder.childElementCount>100)return;
      Array.from(node.children||[]).slice(0,25).forEach(child=>{
        if(child===host||child.id==='slipstream-browser-ui')return;
        const b=doc.createElement('button');b.className='tree-node'+(child===target?' selected':'');
        b.style.paddingLeft=(depth*12+5)+'px';b.textContent='<'+child.tagName.toLowerCase()+(child.id?' id="'+child.id+'"':'')+'>';
        b.addEventListener('click',()=>inspectElement(child));holder.appendChild(b);
        buildTree(child,holder,depth+1,target);
      });
    }
    function inspectElement(el) {
      if(!el||el.nodeType!==1)return;
      contextTarget=el;
      if(highlighted&&highlighted!==el)highlighted.style.outline=highlightStyle;
      highlighted=el;highlightStyle=el.style.outline;el.style.outline='2px solid #1a73e8';
      showPanel('inspect');
    }
    function renderSource() {
      const url=currentURL();
      if(!url){const note=doc.createElement('p');note.className='muted';note.textContent='Open a proxied page to view its source.';panel.appendChild(note);return;}
      const note=doc.createElement('p');note.className='muted';note.textContent='Source returned by the Slipstream upstream transport (without the HTML/JavaScript/CSS rewriting step).';panel.appendChild(note);
      const pre=doc.createElement('pre');pre.className='source';pre.textContent='Loading source…';panel.appendChild(pre);
      const requestURL=proxyPath(url);
      fetch(requestURL,{headers:{'x-sl-view-source':'1'}}).then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.text();}).then(text=>{pre.textContent=text;}).catch(e=>{pre.textContent='Could not load source: '+e.message;});
    }
    function toggleBookmark() {
      const url=currentURL();if(!url)return;
      const index=state.bookmarks.findIndex(b=>b.url===url);
      if(index>=0)state.bookmarks.splice(index,1);
      else state.bookmarks.unshift({url,title:doc.title||hostName(url),createdAt:Date.now()});
      saveState();updateAddress();renderShortcuts();
    }
    function runExtensions(targetDoc,targetURL) {
      const url=targetURL || currentURL(); if(!url)return;
      let target; try { target=new URL(url); } catch (_) { return; }
      const pageDoc=targetDoc || doc;
      state.extensions.filter(ext=>ext.enabled && (!ext.match || target.hostname===ext.match || target.hostname.endsWith('.'+ext.match))).forEach(ext=>{
        if(ext.css){const style=pageDoc.createElement('style');style.dataset.slExtension=ext.id;style.textContent=ext.css;(pageDoc.head||pageDoc.documentElement).appendChild(style);}
        if(ext.js){const script=pageDoc.createElement('script');script.dataset.slExtension=ext.id;script.textContent='try{\\n'+ext.js+'\\n}catch(e){console.error("Slipstream extension "+'+JSON.stringify(ext.name)+',e)}';(pageDoc.head||pageDoc.documentElement).appendChild(script);script.remove();}
      });
    }
    function menuAt(x,y) {
      context.textContent='';
      const items=[
        ['Back','Alt+←',()=>activeLocalPath==='/sl/settings'?closeSettingsView():viewer.contentWindow.history.back()],
        ['Forward','Alt+→',()=>viewer.contentWindow.history.forward()],
        ['Reload','Ctrl+R',()=>viewer.contentWindow.location.reload()],
        ['Bookmark this page','',toggleBookmark],
        ['View page source','Ctrl+U',()=>showPanel('source')],
        ['Inspect','Ctrl+Shift+I',()=>showPanel('inspect')]
      ];
      items.forEach((item,index)=>{
        if(index===3||index===4){const hr=doc.createElement('hr');context.appendChild(hr);}
        const b=doc.createElement('button');const left=doc.createElement('span');left.textContent=item[0];const right=doc.createElement('span');right.className='muted';right.textContent=item[1];b.append(left,right);b.addEventListener('click',()=>{context.classList.add('hidden');item[2]();});context.appendChild(b);
      });
      context.style.left=Math.max(8,Math.min(x,window.innerWidth-235))+'px';
      context.style.top=Math.max(8,Math.min(y,window.innerHeight-260))+'px';
      context.classList.remove('hidden');
    }
    function hideSuggestions(){suggestionBox.classList.add('hidden');suggestions=[];suggestionIndex=-1;}
    function updateSuggestions(value) {
      const q=value.trim().toLowerCase();suggestionBox.textContent='';
      if(!q){hideSuggestions();return;}
      suggestions=state.history.concat(state.bookmarks).filter(v=>(v.url||'').toLowerCase().includes(q)||(v.title||'').toLowerCase().includes(q)).slice(0,6);
      if(!suggestions.length){const div=doc.createElement('div');div.className='suggestion';div.textContent='Search Slipstream for “'+value+'”';suggestionBox.appendChild(div);}
      suggestions.forEach((v,i)=>{const div=doc.createElement('div');div.className='suggestion';const icon=doc.createElement('span');icon.textContent='◷';const text=doc.createElement('span');text.textContent=(v.title||hostName(v.url))+' — '+v.url;div.append(icon,text);div.addEventListener('mousedown',e=>{e.preventDefault();navigate(v.url);hideSuggestions();});suggestionBox.appendChild(div);});
      suggestionBox.classList.remove('hidden');
    }
    function handleAction(action) {
      if(action==='back') { if(activeLocalPath==='/sl/settings') closeSettingsView(); else if(!isHome) viewer.contentWindow.history.back(); }
      else if(action==='forward') { if(!isHome && !activeLocalPath) viewer.contentWindow.history.forward(); }
      else if(action==='reload') { if(!isHome) viewer.contentWindow.location.reload(); }
      else if(action==='home')openNewTab();
      else if(action==='bookmark')toggleBookmark();
      else if(action==='extensions')showPanel('extensions');
      else if(action==='profile')showPanel('about');
      else if(action==='menu')showPanel('menu');
    }
    shadow.addEventListener('click',e=>{
      const button=e.target.closest('[data-action]');
      if(button){handleAction(button.dataset.action);return;}
      if(!e.target.closest('.context'))context.classList.add('hidden');
    });
    address.addEventListener('focus',()=>{address.select();});
    address.addEventListener('input',()=>updateSuggestions(address.value));
    address.addEventListener('keydown',e=>{
      if(e.key==='Enter'){e.preventDefault();navigate(address.value);hideSuggestions();address.blur();}
      else if(e.key==='Escape'){hideSuggestions();address.blur();}
      else if(e.key==='ArrowDown'&&suggestions.length){suggestionIndex=(suggestionIndex+1)%suggestions.length;e.preventDefault();}
    });
    $('home-search').addEventListener('submit',e=>{e.preventDefault();navigate($('home-input').value);});
    doc.addEventListener('contextmenu',e=>{
      if(host.contains(e.target))return;
      e.preventDefault();contextTarget=e.target&&e.target.nodeType===1?e.target:null;menuAt(e.clientX,e.clientY);
    });
    doc.addEventListener('click',e=>{
      if(!host.contains(e.target))context.classList.add('hidden');
    },true);
    doc.addEventListener('keydown',e=>{
      if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='l'){e.preventDefault();address.focus();address.select();}
      else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='t'){e.preventDefault();openNewTab();}
      else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='h'){e.preventDefault();showPanel('history');}
      else if((e.ctrlKey||e.metaKey)&&e.shiftKey&&e.key.toLowerCase()==='i'){e.preventDefault();showPanel('inspect');}
      else if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='u'){e.preventDefault();showPanel('source');}
      else if(e.key==='Escape'){hideSuggestions();context.classList.add('hidden');}
    });
    home.classList.remove('hidden');
    viewer.addEventListener('load',syncViewerState);
    window.addEventListener('message',event=>{
      if(event.source!==viewer.contentWindow || event.origin!==location.origin)return;
      const data=event.data||{};
      if(data.type==='sl:settings-close' && activeLocalPath==='/sl/settings') closeSettingsView();
      else if(data.type==='sl:frame-url' && !isHome && !activeLocalPath && typeof data.url==='string'){
        try{const next=new URL(data.url);if(next.protocol==='http:'||next.protocol==='https:'){activeURL=next.href;activeTitle=hostName(activeURL);setPageRecord();renderTabs();updateAddress();}}catch(_){}
      }
    });
    renderTabs();updateAddress();applyTheme();
    $('home-input').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();navigate($('home-input').value);}});
    const savedActiveTab=state.tabs.find(tab=>tab.id===currentTabId);
    if(savedActiveTab)activateTab(savedActiveTab,true);
    else{setPageRecord();renderTabs();updateAddress();renderShortcuts();}
    window.addEventListener('popstate',()=>{updateAddress();setPageRecord();renderTabs();});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot,{once:true});
  else boot();
})();
