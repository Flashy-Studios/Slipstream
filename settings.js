(function () {
  'use strict';
  const STORE = 'sl:browser:data:v1';
  const DEFAULT_SETTINGS = { theme:'system', search:'duckduckgo', searchConfigured:false,
    proxyEngine:'slipstream', customSearchEngines:[] };
  const BUILT_IN_ENGINES = [
    ['duckduckgo','DuckDuckGo'],['google','Google'],['bing','Bing'],['yahoo','Yahoo'],
    ['brave','Brave Search'],['ecosia','Ecosia'],['startpage','Startpage']
  ];
  const $ = id => document.getElementById(id);
  const EMBEDDED = window.parent !== window;
  if (EMBEDDED) document.documentElement.classList.add('embedded-settings');
  let state = loadState();

  function loadState() {
    try {
      const value = JSON.parse(window.localStorage.getItem(STORE) || '{}');
      const settings = Object.assign({}, DEFAULT_SETTINGS, value.settings || {});
      if (!settings.searchConfigured) settings.search = 'duckduckgo';
      if (!['auto','slipstream','scramjet','ultraviolet'].includes(settings.proxyEngine)) settings.proxyEngine = 'slipstream';
      if (!Array.isArray(settings.customSearchEngines)) settings.customSearchEngines = [];
      return {
        ...value,
        tabs:Array.isArray(value.tabs)?value.tabs:[],
        history:Array.isArray(value.history)?value.history:[],
        bookmarks:Array.isArray(value.bookmarks)?value.bookmarks:[],
        extensions:Array.isArray(value.extensions)?value.extensions:[],
        settings
      };
    } catch (_) {
      return {tabs:[],history:[],bookmarks:[],extensions:[],settings:Object.assign({},DEFAULT_SETTINGS)};
    }
  }
  function saveState() {
    try { window.localStorage.setItem(STORE,JSON.stringify(state)); return true; }
    catch (_) { notice('Settings could not be saved. Check whether browser storage is available.',true); return false; }
  }
  function notice(message,isError) {
    const box=$('custom-message');
    if(box){box.textContent=message;box.classList.toggle('error',!!isError);}
  }
  function applyTheme() { document.documentElement.dataset.theme=state.settings.theme||'system'; }

  function showSection(name,clearSearch) {
    const page=document.querySelector('[data-page="'+name+'"]');
    if(!page)return;
    document.querySelectorAll('[data-page]').forEach(section=>section.classList.toggle('active',section===page));
    document.querySelectorAll('.nav-link').forEach(link=>link.classList.toggle('active',link.dataset.section===name));
    if(clearSearch!==false)$('settings-search').value='';
  }
  function validSearchTemplate(template) {
    const value=String(template||'').trim();
    if(!value.includes('{searchTerms}'))return false;
    try {
      const url=new URL(value.replace(/\{searchTerms\}/g,'slipstream-test'));
      return url.protocol==='https:'&&!!url.hostname;
    } catch (_) { return false; }
  }
  function selectedEngineName() {
    const id=state.settings.search;
    const builtin=BUILT_IN_ENGINES.find(item=>item[0]===id);
    const custom=state.settings.customSearchEngines.find(item=>item.id===id);
    return builtin?builtin[1]:custom?custom.name:'DuckDuckGo';
  }
  function renderSearchOptions() {
    const select=$('search-engine'); select.textContent='';
    BUILT_IN_ENGINES.forEach(([id,name])=>{
      const option=document.createElement('option');option.value=id;option.textContent=name;select.appendChild(option);
    });
    if(state.settings.customSearchEngines.length){
      const group=document.createElement('optgroup');group.label='Added by you';
      state.settings.customSearchEngines.forEach(engine=>{
        const option=document.createElement('option');option.value=engine.id;option.textContent=engine.name;group.appendChild(option);
      });
      select.appendChild(group);
    }
    const allowed=BUILT_IN_ENGINES.some(item=>item[0]===state.settings.search)||
      state.settings.customSearchEngines.some(item=>item.id===state.settings.search);
    if(!allowed)state.settings.search='duckduckgo';
    select.value=state.settings.search;
    $('search-status').textContent='Searches will use '+selectedEngineName()+'.';
  }
  function renderCustomEngines() {
    const holder=$('custom-engines');holder.textContent='';
    if(!state.settings.customSearchEngines.length){
      const empty=document.createElement('div');empty.className='custom-empty';
      empty.textContent='You have not added a custom search engine.';holder.appendChild(empty);return;
    }
    state.settings.customSearchEngines.forEach(engine=>{
      const row=document.createElement('div');row.className='custom-engine';
      const copy=document.createElement('div');copy.className='custom-engine-copy';
      const title=document.createElement('strong');title.textContent=engine.name;
      const template=document.createElement('code');template.textContent=engine.template;
      copy.append(title,template);
      const actions=document.createElement('div');actions.className='custom-engine-actions';
      const use=document.createElement('button');use.className='secondary-button';use.type='button';use.textContent='Use this';
      use.addEventListener('click',()=>{
        state.settings.search=engine.id;state.settings.searchConfigured=true;
        if(!saveState())return;renderSearchOptions();notice(engine.name+' is now your search engine.');
      });
      const remove=document.createElement('button');remove.className='secondary-button danger-button';remove.type='button';remove.textContent='Remove';
      remove.addEventListener('click',()=>{
        state.settings.customSearchEngines=state.settings.customSearchEngines.filter(item=>item.id!==engine.id);
        if(state.settings.search===engine.id){state.settings.search='duckduckgo';state.settings.searchConfigured=true;}
        if(!saveState())return;renderSearchOptions();renderCustomEngines();
      });
      actions.append(use,remove);row.append(copy,actions);holder.appendChild(row);
    });
  }
  function updateProxyStatus() {
    const mode=$('proxy-engine').value;
    const status=$('proxy-status');
    const messages={
      auto:'Auto is selected. Slipstream is the only connected adapter in this build, so it is the only available choice. When Scramjet and Ultraviolet adapters are connected, Auto can compare measured response times.',
      slipstream:'Slipstream is connected and will handle proxy requests.',
      scramjet:'Your preference is saved, but Scramjet is not integrated in this build. Requests will continue through Slipstream until its adapter is installed.',
      ultraviolet:'Your preference is saved, but Ultraviolet is not integrated in this build. Requests will continue through Slipstream until its adapter is installed.'
    };
    status.textContent=messages[mode]||messages.slipstream;
    status.classList.toggle('warning',mode==='scramjet'||mode==='ultraviolet');
    status.classList.toggle('info',mode==='auto'||mode==='slipstream');
  }
  function bindEvents() {
    document.querySelectorAll('.nav-link').forEach(link=>link.addEventListener('click',()=>showSection(link.dataset.section)));
    $('settings-search').addEventListener('input',event=>{
      const query=event.target.value.trim().toLowerCase();
      const links=Array.from(document.querySelectorAll('.nav-link'));
      const matches=links.filter(link=>{
        const section=document.querySelector('[data-page="'+link.dataset.section+'"]');
        return (link.textContent+' '+(section?section.textContent:'')).toLowerCase().includes(query);
      });
      links.forEach(link=>{link.hidden=!!query&&!matches.includes(link);});
      if(query&&matches.length)showSection(matches[0].dataset.section,false);
      if(!query)links.forEach(link=>{link.hidden=false;});
    });
    $('proxy-engine').value=state.settings.proxyEngine||'slipstream';
    $('proxy-engine').addEventListener('change',()=>{
      state.settings.proxyEngine=$('proxy-engine').value;if(!saveState())return;updateProxyStatus();
    });
    renderSearchOptions();
    $('search-engine').addEventListener('change',()=>{
      state.settings.search=$('search-engine').value;state.settings.searchConfigured=true;
      if(!saveState())return;$('search-status').textContent='Searches will use '+selectedEngineName()+'.';
      notice('Search engine preference saved.');
    });
    $('add-engine').addEventListener('click',()=>{
      const name=$('custom-name').value.trim(),template=$('custom-template').value.trim();
      if(!name)return notice('Enter a name for this search engine.',true);
      if(!validSearchTemplate(template))return notice('Use a valid HTTPS URL containing {searchTerms}.',true);
      const id='custom-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,7);
      state.settings.customSearchEngines.push({id,name,template});
      state.settings.search=id;state.settings.searchConfigured=true;
      if(!saveState())return;
      $('custom-name').value='';$('custom-template').value='';
      renderSearchOptions();renderCustomEngines();notice(name+' was added and selected.');
    });
    $('theme').value=state.settings.theme||'system';
    $('theme').addEventListener('change',()=>{
      state.settings.theme=$('theme').value;if(!saveState())return;applyTheme();
    });
    $('clear-history').addEventListener('click',()=>{
      if(!window.confirm('Clear Slipstream browsing history?'))return;
      state.history=[];if(saveState())notice('Slipstream browsing history cleared.');
    });
    $('clear-bookmarks').addEventListener('click',()=>{
      if(!window.confirm('Remove all Slipstream bookmarks?'))return;
      state.bookmarks=[];if(saveState())notice('Slipstream bookmarks cleared.');
    });
    $('reset-settings').addEventListener('click',()=>{
      if(!window.confirm('Reset Slipstream preferences to their defaults? Your history and bookmarks will remain.'))return;
      state.settings=Object.assign({},DEFAULT_SETTINGS,{searchConfigured:true});
      if(!saveState())return;
      $('proxy-engine').value=state.settings.proxyEngine;$('theme').value=state.settings.theme;
      renderSearchOptions();renderCustomEngines();updateProxyStatus();applyTheme();
      notice('Preferences reset. DuckDuckGo is your default search engine.');
    });
    function leaveSettings(event) {
      if (EMBEDDED) {
        event.preventDefault();
        window.parent.postMessage({type:'sl:settings-close'},location.origin);
      }
    }
    $('back-home').addEventListener('click',leaveSettings);
    $('bottom-home').addEventListener('click',leaveSettings);
  }
  applyTheme();
  renderCustomEngines();
  bindEvents();
  updateProxyStatus();
})();
