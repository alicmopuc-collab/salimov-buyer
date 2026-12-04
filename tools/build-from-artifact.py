# Converts the Claude-artifact version of the app (../salimov-buyer/index.html) into the standalone site page.
import re, sys
src = sys.argv[1] if len(sys.argv) > 1 else '/home/user/salimov-buyer/index.html'
s = open(src).read()
def R(a, b):
    global s
    assert s.count(a) == 1, (a[:90], s.count(a)); s = s.replace(a, b)

# --- storage layer -> HTTP API
a = s.index('let DB=null, ASSETS=null, USER=null;'); b = s.index('/* =========================================================\n   HELPERS')
s = s[:a] + r'''const uidGen = ()=> Date.now().toString(36)+Math.random().toString(36).slice(2,8);
function lsGet(k){ try{ return JSON.parse(localStorage.getItem(k)||'null'); }catch(e){ return null; } }
function lsSet(k,v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){} }
function applyConfig(name, data){
  if(name==='catalog'){
    if(data && Array.isArray(data.cats) && data.cats.length) S.catalog = {cats:data.cats, grades:(Array.isArray(data.grades)&&data.grades.length)?data.grades:DEFAULT_GRADES};
    else S.catalog = {cats:DEFAULT_CATS, grades:DEFAULT_GRADES};
  }
  if(name==='site') S.site = {...DEFAULT_SITE, ...(data||{})};
}
const TOK='sb.tokens', ME='sb.me';
function myTokens(){ const t=lsGet(TOK); return Array.isArray(t)?t:[]; }
async function api(path, method='GET', body){
  const r = await fetch(path, {method, headers: body?{'Content-Type':'application/json'}:{}, body: body?JSON.stringify(body):undefined, credentials:'same-origin'});
  let j=null; try{ j=await r.json(); }catch(e){}
  if(!r.ok){ const e=new Error((j&&j.error)||('HTTP '+r.status)); e.status=r.status; throw e; }
  return j||{};
}
let readyResolve; const ready = new Promise(r=>readyResolve=r);
async function refresh(){
  try{
    const pub = await api('/api/public');
    applyConfig('catalog', pub.catalog); applyConfig('site', pub.site); S.isAdmin = S.isOwner = !!pub.admin;
    const mine = await api('/api/my','POST',{tokens:myTokens()});
    const myIds = new Set(mine.requests.map(r=>r.id));
    let reqs = mine.requests, offs = mine.offers;
    if(S.isAdmin){ const st = await api('/api/admin/state'); reqs = st.requests; offs = st.offers; }
    S.requests = reqs.map(r=>({...r, uid: myIds.has(r.id)?'me':'client:'+r.contact})).sort((x,y)=>y.createdAt-x.createdAt);
    S.offers = offs;
    const prof={}; S.requests.forEach(r=>{ const k='client:'+r.contact; if(!prof[k]) prof[k]={uid:k, name:r.name, contact:r.contact, city:r.city, role:'client', createdAt:r.createdAt}; });
    const m=lsGet(ME); if(m) prof.me={...m, uid:'me'};
    S.profiles=prof; S.slow=false; S.mode='live';
  }catch(e){ S.slow=true; }
  readyResolve(); render();
}
async function put(col,id,data){ await ready;
  if(col==='requests'){
    const res = await api('/api/requests','POST',{...data, photos:(data.photos||[]).map(p=>p.url)});
    const t=myTokens(); t.push({id:res.id, token:res.token}); lsSet(TOK,t);
    data.id=res.id;
  } else if(col==='profiles'){ lsSet(ME,{name:data.name, contact:data.contact, city:data.city}); return; }
  else if(col==='offers'){ await api('/api/admin/offers','POST',{reqId:data.reqId, price:data.price, days:data.days, comment:data.comment}); }
  else if(col==='config'){ if(id==='blocked') return; await api('/api/admin/config/'+id,'PUT',{value:data}); }
  await refresh(); }
async function patch(col,id,data){ await ready;
  if(col!=='requests') return;
  const tok=(myTokens().find(t=>t.id===id)||{}).token;
  if(data.chosenOffer) await api('/api/requests/'+id+'/accept','POST',{token:tok, offerId:data.chosenOffer});
  else if(S.isAdmin) await api('/api/admin/requests/'+id,'PATCH',{status:data.status});
  else if(data.status==='closed') await api('/api/requests/'+id+'/cancel','POST',{token:tok});
  await refresh(); }
async function remove(col,id){ await ready;
  await api('/api/admin/'+col+'/'+id,'DELETE'); await refresh(); }
async function init(){ S.uid='me'; render(); await refresh(); setInterval(()=>{ if(!document.hidden && !openModalFn && !S.catDirty && S.route!=='new' && !(S.route==='admin'&&(S.adminTab==='site'||S.adminTab==='catalog'))) refresh(); }, 30000); }

''' + s[b:]

R("const S = {\n  mode:'loading',", "const S = {\n  mode:'loading',")
# photos: always data URLs (server stores them)
a = s.index('async function photoToStored(file){'); b = s.index('async function addPhotos(files){')
s = s[:a] + '''async function photoToStored(file){
  const {canvas}=await compress(file, 1600, .82);
  return {url: canvas.toDataURL('image/jpeg', .82)};
}
''' + s[b:]
R("function safeUrl(u){ u=String(u||''); return (u.startsWith('https://')||u.startsWith('/_blob/')||u.startsWith('data:image/')) ? u : ''; }",
  "function safeUrl(u){ u=String(u||''); return (u.startsWith('https://')||u.startsWith('/uploads/')||u.startsWith('data:image/')) ? u : ''; }")
R("    S.newDraft=null; go('my'); showSent(req);", "    S.newDraft=null; go('my'); showSent(S.requests.find(x=>x.id===req.id)||req);")
R("err.textContent = ex && ex.code==='invalid_argument' ? 'Не получилось сохранить: у вас доступ только на просмотр, либо фото слишком большие. Попробуйте убрать фото.' : 'Не получилось отправить. Проверьте соединение и попробуйте ещё раз.';",
  "err.textContent = (ex && ex.message && ex.status) ? ex.message : 'Не получилось отправить. Проверьте соединение и попробуйте ещё раз.';")
R("function me(){ return S.profiles[S.uid] || null; }", "function me(){ return S.profiles.me || null; }")
# banner
a = s.index('function modeBanner(){'); b = s.index('function catCard(')
s = s[:a] + "function modeBanner(){\n  if(S.slow) return `<div class=\"banner\">Нет связи с сервером. Проверьте интернет и обновите страницу.</div>`;\n  return '';\n}\n" + s[b:]
# admin login instead of "доступ закрыт"
a = s.index('  if(!S.isAdmin) return `<section class="block">'); b = s.index('\n', a)
s = s[:a] + '''  if(!S.isAdmin) return `<section class="block"><div class="wrap" style="max-width:440px"><form class="card stack" id="loginForm">
    <div><div class="eyebrow">Только владелец</div><h2 style="font-size:28px;margin-top:6px">Вход в админку</h2></div>
    <label class="f">Пароль<span style="position:relative;display:block"><input class="input" type="password" id="lPass" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" required style="padding-right:96px"><button type="button" class="btn sm" id="lEye" style="position:absolute;right:6px;top:50%;transform:translateY(-50%)" onclick="const i=document.getElementById('lPass');i.type=i.type==='password'?'text':'password';this.textContent=i.type==='password'?'Показать':'Скрыть';i.focus()">Показать</button></span></label>
    <button type="button" class="btn gold" style="width:100%;justify-content:center" onclick="const b=this,e=document.getElementById('lErr');b.disabled=true;fetch('/api/admin/tg-link',{method:'POST'}).then(r=>r.json().then(j=>{e.textContent=r.ok?'Ссылка для входа отправлена вам в Telegram. Откройте её.':(j.error||'Ошибка');})).catch(()=>{e.textContent='Нет связи';}).finally(()=>{b.disabled=false;})">Войти через Telegram</button>
    <div class="muted" style="font-size:13px;text-align:center">или по паролю</div>
    <div style="display:flex;gap:12px;align-items:center"><button class="btn" type="submit">Войти</button></div>
    <div class="muted" id="lErr" style="font-size:14px"></div>
    <a class="muted" href="#home" style="font-size:13px">← Вернуться на сайт</a></form></div></section>`;''' + s[b:]
R("""    <span class="lock" style="margin-left:auto">Только владелец</span><a class="btn sm" href="#home">Открыть сайт</a></div></div>""",
  """    <span class="lock" style="margin-left:auto">Только владелец</span><a class="btn sm" href="#home">Открыть сайт</a><button class="btn sm" data-act="logout">Выйти</button><button class="btn sm" data-act="logoutall" title="Сбросить вход на всех телефонах и компьютерах">Выйти везде</button></div></div>""")
R("""<span class="muted" style="font-size:13px">${S.mode==='shared'?'Общие данные · обновляются в реальном времени':'Демо-режим · данные этого браузера'}</span>""",
  """<button class="btn sm" data-act="tgtest">Проверить Telegram</button>""")
R("  if(e.target.id==='profileForm'){ e.preventDefault(); saveProfile(); }",
  """  if(e.target.id==='profileForm'){ e.preventDefault(); saveProfile(); }
  if(e.target.id==='loginForm'){ e.preventDefault(); try{ await api('/api/admin/login','POST',{password:$('#lPass').value}); await refresh(); toast('Добро пожаловать'); }catch(ex){ $('#lErr').textContent=ex.message||'Ошибка'; } }""")
R("  if(d.act==='close'){ closeModal(); return; }",
  """  if(d.act==='close'){ closeModal(); return; }
  if(d.act==='logout'){ await api('/api/admin/logout','POST').catch(()=>{}); await refresh(); go('home'); return; }
  if(d.act==='logoutall'){ await api('/api/admin/logout-all','POST').catch(()=>{}); toast('Вход сброшен на всех устройствах'); await refresh(); go('home'); return; }
  if(d.act==='tgtest'){ try{ await api('/api/admin/telegram-test','POST'); toast('Сообщение отправлено в Telegram'); }catch(ex){ toast(ex.message); } return; }""")
# users tab: no blocking
R("""<th>Заявок</th><th>Доступ</th>""", """<th>Заявок</th>""")
s = re.sub(r"""\n    <td>\$\{isBlocked\(u\.uid\)\?`<button class="btn xs" data-block=.*?</td></tr>`""", "</tr>`", s, flags=re.S)
R("""Клиенты появляются после первой заявки. Можно ограничить доступ.""", """Клиенты появляются после первой заявки.""")
R("""colspan="5" class="muted" style="text-align:center;padding:30px">Клиентов пока нет""", """colspan="4" class="muted" style="text-align:center;padding:30px">Клиентов пока нет""")
R("S.requests.filter(r=>r.uid===u.uid).length", "S.requests.filter(r=>r.uid===u.uid||(u.uid==='me'&&r.uid==='me')).length")
# 'my' should not show other clients' requests even for admin
R("  const mine=S.requests.filter(r=>r.uid===S.uid);", "  const mine=S.requests.filter(r=>r.uid==='me');")

# --- document skeleton for a real site
head = '''<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="description" content="Salimov Buyer: найдём любую вещь под ваш запрос. Авто и запчасти, одежда, обувь, часы, сумки, парфюмерия, мебель, текстиль и товары для дома.">
<meta name="theme-color" content="#F2ECE1">
<script>if(/tgWebApp/.test(location.hash))document.write('<script src="https://telegram.org/js/telegram-web-app.js"><\\/script>')</script>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40'%3E%3Crect x='6' y='6' width='28' height='28' transform='rotate(45 20 20)' fill='%23F2ECE1' stroke='%23A07D3E' stroke-width='1.6'/%3E%3Crect x='9.5' y='9.5' width='21' height='21' transform='rotate(45 20 20)' fill='%231F1A13'/%3E%3Ctext x='20' y='26.5' text-anchor='middle' font-family='Georgia,serif' font-style='italic' font-size='18' fill='%23F2E6CC'%3ES%3C/text%3E%3C/svg%3E">
<style>[hidden]{display:none!important}body{margin:0}img{max-width:100%}:root{padding-bottom:env(safe-area-inset-bottom,0px)}</style>
'''
s = s.replace('<meta name="claude:viewport-fit-sides" content="cover">\n', '')
a = s.index('</style>') + len('</style>')
s = head + s[:a] + '\n</head>\n<body>\n' + s[a:] + '\n</body>\n</html>\n'
R("async function init(){ S.uid='me';", """async function init(){ S.uid='me';
  const TW = window.Telegram && window.Telegram.WebApp;
  if(TW && TW.initData){
    try{ TW.ready(); TW.expand(); TW.setHeaderColor('#F2ECE1'); TW.setBackgroundColor('#F2ECE1'); if(TW.disableVerticalSwipes) TW.disableVerticalSwipes(); }catch(e){}
    document.body.classList.add('in-tg');
    const u=(TW.initDataUnsafe||{}).user;
    if(u && !lsGet(ME)) lsSet(ME, {name:[u.first_name,u.last_name].filter(Boolean).join(' '), contact:u.username?'@'+u.username:''});
    history.replaceState(null,'',location.pathname); S.route='home';
    fetch('/api/admin/tg-webapp',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:TW.initData}),credentials:'same-origin'}).then(r=>r.json()).then(j=>{ if(j.ok) refresh(); }).catch(()=>{});
  }""")
R("setInterval(()=>{ if(!document.hidden && !openModalFn",
  "setInterval(()=>{ const ae=document.activeElement; if(ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return; if(S.route==='admin' && !S.isAdmin) return; if(!document.hidden && !openModalFn")
open('/home/user/salimov-site/public/index.html', 'w').write(s)
print('built', len(s))

