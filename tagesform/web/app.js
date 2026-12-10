'use strict';
const root=document.getElementById('app'),tip=document.getElementById('tip');
let S={},R=null,A=null,days=30,seq=0;
const DE=new Intl.NumberFormat('de-DE',{maximumFractionDigits:1}),n=v=>v==null?'–':DE.format(v);
// Elemente immer über textContent: Daten können nie als HTML wirken.
function h(tag,a,...kids){const e=document.createElement(tag);for(const[k,v]of Object.entries(a||{})){if(k.startsWith('on'))e.addEventListener(k.slice(2),v);else if(v===true)e.setAttribute(k,'');else if(v!=null&&v!==false)e.setAttribute(k,v)}for(const c of kids.flat())if(c!=null&&c!==false)e.append(c);return e}
function s(tag,a,...kids){const e=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const[k,v]of Object.entries(a||{}))if(v!=null)e.setAttribute(k,v);for(const c of kids.flat())if(c!=null)e.append(c);return e}
async function api(path,data,method){const o={method:method||(data!==undefined?'POST':'GET'),headers:{'X-Tagesform':'1'}};if(data!==undefined){o.body=JSON.stringify(data);o.headers['Content-Type']='application/json'}
 let r;try{r=await fetch('/api/'+path,o)}catch{throw Error('Server nicht erreichbar')}
 const j=await r.json().catch(()=>null);if(!r.ok){if(r.status===401&&S.user){S={};start()}throw Error(j?.error||'Fehler '+r.status)}return j}
const show=(...k)=>{tip.hidden=true;root.replaceChildren(...k.flat().filter(Boolean))};
const dm=d=>d.slice(8,10)+'.'+d.slice(5,7)+'.',hm=m=>m==null?'–':Math.floor(m/60)+' h '+String(m%60).padStart(2,'0'),when=t=>t?dm(t)+' '+t.slice(11,16):'–';
const unix=t=>t?new Date(t*1000).toLocaleString('de-DE',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}):'noch nie';

function form(fields,button,submit,cls){const err=h('p',{class:'err',role:'alert'}),btn=h('button',{class:cls||'main'},button),inputs={};
 const f=h('form',{onsubmit:async e=>{e.preventDefault();btn.disabled=true;err.textContent='';const v={};for(const k in inputs)v[k]=inputs[k].value;try{await submit(v,f)}catch(x){err.textContent=x.message}btn.disabled=false}},
 fields.map(([k,label,type,ac,hint])=>{inputs[k]=h('input',{type:type||'text',autocomplete:ac||'off',required:true,maxlength:200,autocapitalize:'none'});return h('label',{},label,inputs[k],hint&&h('small',{},hint))}),err,h('div',{},btn));return f}
const authCard=(t,sub,f)=>show(h('div',{class:'card auth'},h('h1',{},t),h('p',{class:'sub'},sub),f));
const PWH='Mindestens 10 Zeichen';

async function start(){
 const inv=location.hash.match(/^#einladung=([0-9a-f]{64})$/);
 try{S=await api('status')}catch(e){return show(h('div',{class:'card alert'},h('p',{},e.message),h('button',{onclick:start},'Erneut versuchen')))}
 if(inv&&!S.setup)return authCard('Zugang einrichten','Name wählen. Bei einem Link zum Zurücksetzen bleibt dein bisheriger Name erhalten.',form([['name','Name','text','username'],['password','Neues Passwort','password','new-password',PWH]],'Zugang einrichten',async v=>{await api('invite/accept',{...v,code:inv[1]});history.replaceState(null,'','/');start()}));
 if(S.setup)return authCard('Tagesform einrichten','Das erste Konto verwaltet Einladungen. Den Einrichtungscode zeigt Umbrel bei der App als Passwort an.',form([['code','Einrichtungscode','password'],['name','Dein Name','text','username'],['password','Neues Passwort','password','new-password',PWH]],'Einrichten',async v=>{await api('setup',v);start()}));
 if(!S.user)return authCard('Tagesform','Melde dich mit deinem eigenen Konto an.',form([['name','Name','text','username'],['password','Passwort','password','current-password']],'Anmelden',async v=>{await api('login',v);start()}));
 if(!S.user.connected&&!S.user.had_connection)return settings(true);
 dashboard()}

let tab='tag',sel=null,N=[],onDash=false;
const TABS=[['tag','Heute'],['woche','Woche'],['schlaf','Schlaf'],['erholung','Erholung'],['belastung','Training']];
const WD=['Sonntag','Montag','Dienstag','Mittwoch','Donnerstag','Freitag','Samstag'];
const dayName=d=>{const D=R.days,i=D.findIndex(x=>x.date===d);return i===D.length-1?'Heute':i===D.length-2?'Gestern':WD[new Date(d+'T12:00').getDay()]};
// Farbstufen nach Whoop-Vorbild, angewendet auf die Suunto-Balance.
const zone=p=>p>=67?['--good','Hoch']:p>=34?['--mid','Mittel']:['--low','Niedrig'];
function head(title,back){return h('header',{},h('h1',{},title),back&&h('button',{onclick:dashboard},'Zum Dashboard'))}

// Ring: pct=null bleibt leer. Fehlende Messung ist nicht 0 %.
function ring(label,value,unit,pct,color,sub,target){const r=52,c=2*Math.PI*r,g=s('svg',{viewBox:'0 0 120 120','aria-hidden':'true'},s('circle',{cx:60,cy:60,r,fill:'none',stroke:'var(--track)','stroke-width':8}));
 if(pct!=null&&pct>0)g.append(s('circle',{cx:60,cy:60,r,fill:'none',stroke:`var(${color})`,'stroke-width':8,'stroke-linecap':'round','stroke-dasharray':`${Math.min(1,pct/100)*c} ${c}`,transform:'rotate(-90 60 60)'}));
 return h('button',{class:'dial',onclick:()=>{tab=target;render()}},h('span',{class:'ring'},g,h('span',{class:'num'},h('b',{},value),unit&&h('i',{},unit))),h('span',{class:'cap'},label),h('small',{},sub))}

// Anstrengung in Worten; intern aus Suuntos Trainingslast, ohne Puls keine Angabe.
const EFF={leicht:'leicht',mittel:'mittel',fordernd:'fordernd','':'ohne Pulsdaten'};
const than=p=>p==null?null:p>125?'mehr als gewohnt':p<75?'weniger als gewohnt':'ähnlich wie gewohnt';
// 7-Tage-Belastung im Verhältnis zum Wochenschnitt der vier Wochen davor.
function loadAt(i){const sum=(a,b)=>R.days.slice(Math.max(0,a),b).reduce((x,d)=>x+(d.tss||0),0),week=sum(i-6,i+1),usual=i>=34?sum(i-34,i-6)/4:null;return{week,usual,pct:usual?week/usual*100:null}}
function usual(b,v){if(v==null||b.usual_median==null)return'noch kein Vergleich';return v<b.usual_low?'▼ unter üblich':v>b.usual_high?'▲ über üblich':'● wie üblich'}

async function dashboard(){const my=++seq;onDash=true;try{const[st,adv,r,x]=await Promise.all([api('status'),api('advice'),api('report?days='+Math.max(90,days)),api('report?days='+days)]);if(my!==seq)return;S=st;A=adv;R=r;loaded=Date.now();N=x.notes}catch(e){if(S.user)show(head('Tagesform'),h('div',{class:'card alert'},e.message,h('div',{class:'row'},h('button',{onclick:dashboard},'Erneut versuchen'))));return}
 if(!S.user)return start();render()}

function render(){const D=R.days;let i=D.findIndex(d=>d.date===sel);if(i<0)i=D.length-1;const d=D[i],cut=D.slice(-days),isToday=i===D.length-1;
 const go=k=>{const t=D[i+k];if(t){sel=t.date;render()}};
 const errs=S.sync.filter(x=>x.error),bad=S.sync.filter(x=>x.bad_lines);
 const top=h('header',{class:'top'},h('span',{class:'brand'},S.user.name),h('button',{class:'ghost',disabled:!S.user.connected,onclick:async e=>{const b=e.target;b.disabled=true;b.textContent='Wird abgerufen …';try{await api('sync',{});setTimeout(()=>onDash&&dashboard(),20000)}catch(x){b.textContent=x.message}}},'Abrufen'),h('button',{class:'ghost',onclick:()=>settings()},'Einstellungen'),stand());
 const nav=h('nav',{class:'tabs','aria-label':'Bereiche'},TABS.map(([k,l])=>h('button',{'aria-current':k===tab?'page':null,onclick:()=>{tab=k;render();scrollTo(0,0)}},l)));
 const daybar=h('div',{class:'daybar'},h('button',{'aria-label':'Tag zurück',disabled:i===0,onclick:()=>go(-1)},'‹'),h('div',{},h('b',{},dayName(d.date)),h('small',{},dm(d.date)+d.date.slice(0,4))),h('button',{'aria-label':'Tag vor',disabled:isToday,onclick:()=>go(1)},'›'));
 const range=h('div',{class:'seg',role:'group','aria-label':'Zeitraum'},[14,30,90,180].map(x=>h('button',{'aria-pressed':String(x===days),onclick:()=>{days=x;dashboard()}},x+' T')));
 const alerts=[!S.user.connected&&h('div',{class:'card alert'},h('p',{},'Suunto ist nicht verbunden. Es kommen keine neuen Daten an.'),h('button',{class:'main',onclick:()=>settings()},'Suunto verbinden')),
  S.alarm&&h('div',{class:'card alert',role:'alert'},h('h2',{},'Abruf gestört'),h('p',{},S.alarm.text)),
  !S.alarm&&errs.length>0&&S.user.connected&&h('div',{class:'card alert'},'Letzter Abruf mit Fehlern: '+errs.map(e=>NAMES[e.stream]+' ('+e.error+')').join(', ')),
  bad.length>0&&h('div',{class:'card alert'},'Unlesbare Datensätze beim letzten Abruf: '+bad.map(e=>NAMES[e.stream]+' '+e.bad_lines).join(', ')),
  isToday&&R.data_age_hours>36&&h('div',{class:'card alert'},'Die letzten Uhrdaten sind von '+when(R.last_data)+'.')];
 const z=d.sleep,goal=S.user.sleep_goal,rec=d.recovery_morning_pct,ld=loadAt(i),mins=R.workouts.filter(w=>w.date===d.date).reduce((x,w)=>x+w.minutes,0);
 const body={tag:()=>[daybar,i>=D.length-8&&counters(d),isToday&&coach(),
   h('section',{class:'dials'},
    ring('Schlaf',z?String(Math.round(z.asleep_min/goal*100)):'–',z?'%':'',z?z.asleep_min/goal*100:null,'--sleep',z?hm(z.asleep_min)+' von '+hm(goal):'nicht erfasst','schlaf'),
    ring('Erholung',rec==null?'–':String(rec),rec==null?'':'%',rec,rec==null?'--track':zone(rec)[0],rec==null?'keine belastbare Messung':zone(rec)[1]+' · laut Uhr','erholung'),
    isToday&&A.group==='erwachsen'?ring('Woche',A.done_week+'/'+A.target,'',A.done_week/A.target*100,'--strain',mins?'heute '+hm(mins):'Trainingstage','woche'):ring('Training',n(mins),'min',null,'--strain',than(ld.pct)?'7 Tage: '+than(ld.pct):'','belastung')),
   h('h2',{class:'cap'},'Aktivitäten'),acts(R.workouts.filter(w=>w.date===d.date)),
   h('details',{},h('summary',{},'Messwerte und Datenlage'),h('section',{class:'monitor'},
    cell('HRV',z?.hrv_ms,'ms',usual(R.hrv,z?.hrv_ms),'Zeigt, wie entspannt dein Körper nachts war. Eher höher ist gut.'),cell('Puls im Schlaf',z?.sleep_hr_avg,'bpm',usual(R.sleep_hr,z?.sleep_hr_avg),'Höher als üblich: oft Anstrengung, wenig Schlaf oder ein Infekt.'),cell('Tiefster Puls',z?.sleep_hr_min,'bpm','im Schlaf'),
    cell('Schritte',d.steps,'',d.steps==null?'Uhr nicht getragen':d.complete?'ganzer Tag':isToday?'bisher heute':'nur '+n(d.wear_hours)+' h getragen')),
   isToday&&h('section',{class:'coach'},h('h2',{class:'cap'},'Datenlage'),h('ul',{},N.map(x=>h('li',{},x))),h('small',{},'Letzte Uhrdaten '+when(R.last_data)+(R.recovery_now_pct==null?'':' · Erholung aktuell '+R.recovery_now_pct+' % ('+when(R.recovery_now_at)+')'))))],
  woche:week,
  schlaf:()=>[plan(),daybar,h('section',{class:'card'},z?[h('div',{class:'hero'},h('b',{},hm(z.asleep_min)),h('span',{},z.start.slice(11)+' – '+z.end.slice(11)+' · Ziel '+hm(goal))),stages(z),z.efficiency_pct!=null&&h('p',{class:'sub'},'Geschlafen: '+z.efficiency_pct+' % der Zeit im Bett'),d.nap_min>0&&h('p',{class:'sub'},'Nickerchen: '+d.nap_min+' min')]:h('p',{class:'sub'},'Für diesen Tag ist keine Nacht erfasst.'+(d.nap_min?' Nickerchen: '+d.nap_min+' min.':''))),range,
   chartCard('Schlaffenster','Je Nacht von Einschlafen bis Aufwachen. Gleich lange, gleich hohe Balken heißen: regelmäßiger Rhythmus.',full(()=>windows(cut,A.sleep_plan)),A.sleep_plan?.wake_step?[['Nacht','--sleep'],['Aufstehen (Etappe)','--good'],['Licht aus','--mid']]:[['Nacht','--sleep']],
    table(['Aufwachtag','eingeschlafen','aufgewacht'],cut.filter(d=>d.sleep).reverse().map(d=>[dm(d.date),d.sleep.start.slice(11),d.sleep.end.slice(11)]))),
   chartCard('Schlafdauer','Stunden ohne Wachzeit, nach Aufwachtag. Lücke = nicht erfasst.',full(()=>bars(cut,[['deep_min','Tiefschlaf','--s1'],['light_min','Leicht','--s2'],['rem_min','REM','--s3']],d=>d.sleep,v=>v/60,'h')),[['Tiefschlaf','--s1'],['Leichtschlaf','--s2'],['REM','--s3']],
    table(['Aufwachtag','von – bis','Schlaf','wach','tief','leicht','REM','im Bett geschlafen','Suunto-Qualität','HRV','Puls Ø','Puls min','Nickerchen'],cut.filter(d=>d.sleep||d.nap_min).reverse().map(d=>{const x=d.sleep||{};return[dm(d.date),d.sleep?x.start.slice(11)+' – '+x.end.slice(11):'–',hm(x.asleep_min),n(x.awake_min),n(x.deep_min),n(x.light_min),n(x.rem_min),x.efficiency_pct==null?'–':x.efficiency_pct+' %',x.quality_pct==null?'–':x.quality_pct+' %',n(x.hrv_ms),n(x.sleep_hr_avg),n(x.sleep_hr_min),d.nap_min?d.nap_min+' min':'–']})))],
  erholung:()=>[daybar,h('section',{class:'card'},h('div',{class:'hero'},h('b',{},rec==null?'–':rec+' %'),h('span',{},rec==null?'keine belastbare Messung':zone(rec)[1]+' · Suunto-Balance nach dem Aufwachen'))),range,
   chartCard('Erholung am Morgen','Suunto-Balance, nicht der Whoop-Wert. Farbe: ab 67 % hoch, ab 34 % mittel.',full(()=>bars(cut,[['recovery_morning_pct','Erholung','--good']],d=>d.recovery_morning_pct==null?null:d,v=>v,'%',d=>zone(d.recovery_morning_pct)[0])),[['Hoch','--good'],['Mittel','--mid'],['Niedrig','--low']],table(['Tag','Erholung','Stufe'],cut.filter(d=>d.recovery_morning_pct!=null).reverse().map(d=>[dm(d.date),d.recovery_morning_pct+' %',zone(d.recovery_morning_pct)[1]]))),
   h('div',{class:'two'},chartCard('HRV','Zeigt, wie entspannt dein Körper nachts war. Eher höher ist gut. Vergleiche nur mit dir selbst.',half(()=>line(cut,d=>d.sleep?.hrv_ms,'ms'))),chartCard('Puls im Schlaf','Durchschnitt je Nacht.',half(()=>line(cut,d=>d.sleep?.sleep_hr_avg,'bpm'))))],
  belastung:()=>[daybar,h('section',{class:'card'},h('div',{class:'hero'},h('b',{},hm(weekMin(i))),h('span',{},'in den 7 Tagen bis hier · '+(than(ld.pct)?'Anstrengung '+than(ld.pct):'noch kein Vergleich'))),acts(R.workouts.filter(w=>w.date===d.date))),range,
   h('div',{class:'two'},chartCard('Training je Woche','Minuten der aufgezeichneten Trainings.',half(()=>bars(R.weeks.slice(-Math.ceil(days/7)-1).map(w=>({...w,date:w.week})),[['minutes','Minuten','--strain']],w=>w,v=>v,'min')),null,table(['Woche','Minuten','Anzahl'],[...R.weeks].reverse().map(w=>[w.week,w.minutes,w.count]))),
    chartCard('Schritte','Grau = unvollständig: heute oder unter 10 Stunden getragen.',half(()=>bars(cut,[['steps','Schritte','--strain']],d=>d.steps==null?null:d,v=>v,'',d=>d.complete?null:'--dim')),[['ganzer Tag','--strain'],['unvollständig','--dim']],table(['Tag','Schritte','Tragezeit','ausgeschlossen'],[...cut].reverse().map(d=>[dm(d.date),n(d.steps),n(d.wear_hours)+' h',n(d.excluded_hours)+' h'])))),
   cut.some(d=>d.reps)&&h('div',{class:'two'},EX.map(([k,t])=>chartCard(t,'Wiederholungen je Tag.',half(()=>bars(cut,[[k,t,'--strain']],d=>d.reps?.[k]?d.reps:null,v=>v,'')),null,table(['Tag','Anzahl'],cut.filter(d=>d.reps?.[k]).reverse().map(d=>[dm(d.date),d.reps[k]]))))),
   h('section',{class:'card'},h('h2',{},'Trainings'),(w=>w.length?table(['Datum','Sportart','Dauer','km','Anstieg','Puls Ø','Puls max','Anstrengung'],w.map(w=>[when(w.start),w.sport,hm(w.minutes),w.km?n(w.km):'–',w.ascent_m?w.ascent_m+' m':'–',n(w.hr_avg),n(w.hr_max),EFF[w.effort]])):h('p',{class:'sub'},'Keine Trainings im Zeitraum.'))(R.workouts.filter(w=>w.date>=cut[0].date)))]}[tab]();
 show(top,nav,alerts.filter(Boolean),body.flat().filter(Boolean),h('p',{class:'sub foot'},'Kein Medizinprodukt. Werte der Uhr sind Schätzungen. Nicht mit Whoop verbunden.'))}

const weekMin=i=>{const set=new Set(R.days.slice(Math.max(0,i-6),i+1).map(d=>d.date));return R.workouts.filter(w=>set.has(w.date)).reduce((x,w)=>x+w.minutes,0)};
const LV={ruhe:['--sleep','Ruhe'],locker:['--mid','Locker'],normal:['--good','Normal'],fordernd:['--strain','Fordernd'],geschafft:['--good','Geschafft']};
const FEEL=[['fit','Fit'],['normal','Normal'],['muede','Müde'],['krank','Krank'],['schmerzen','Schmerzen']];
async function save(path,v){try{await api(path,v);await dashboard()}catch(e){alert(e.message)}}
const ask=()=>h('section',{class:'coach now'},h('h2',{},'Für wen sind die Empfehlungen?'),h('p',{class:'sub'},'Kinder und Jugendliche bekommen andere Hinweise als Erwachsene.'),h('div',{class:'row'},h('button',{class:'main',onclick:()=>save('profile',{group:'erwachsen'})},'Erwachsen'),h('button',{class:'main',onclick:()=>save('profile',{group:'jugend'})},'Unter 18')));
// Empfehlung des Tages: erst die Entscheidung, dann Grund und Sicherheit.
function coach(){if(!A.group)return ask();const[c,l]=LV[A.level];
 return h('section',{class:'coach now',style:`--lv:var(${c})`},h('span',{class:'lv'},h('i',{}),l),h('h2',{class:'big'},A.title),h('p',{class:'what'},A.what),A.safety&&h('p',{class:'safe'},A.safety),
  A.tomorrow&&h('p',{},h('b',{},'Morgen: '),A.tomorrow),A.evening&&h('p',{},h('b',{},'Heute Abend: '),A.evening),
  A.why.length>0&&[h('h3',{},'Warum?'),h('ul',{},A.why.map(x=>h('li',{},x)))],
  h('small',{},'Sicherheit: '+A.confidence+'. '+A.missing),
  h('h3',{},'Wie fühlst du dich heute?'),h('div',{class:'feel',role:'group','aria-label':'Befinden'},FEEL.map(([k,t])=>h('button',{'aria-pressed':String(A.feel===k),onclick:()=>save('checkin',{feel:A.feel===k?'':k})},t))))}
function week(){if(!A.group)return[ask()];const ul=v=>h('ul',{},v.map(x=>h('li',{},x)));
 return[h('section',{class:'card'},h('h2',{},'Deine Woche'),h('p',{class:'sub'},A.week_title),h('div',{class:'plan'},A.plan.map(p=>h('div',{class:'pd '+p.state+(p.date===A.date?' today':'')},h('b',{},WD[new Date(p.date+'T12:00').getDay()].slice(0,2)),h('span',{class:'mk','aria-hidden':'true'},p.state==='geschafft'?'✓':p.state==='vorschlag'?'○':''),h('span',{},p.text+(p.date===A.date?' · heute':''))))),A.group==='erwachsen'&&h('small',{},'Der Plan passt sich täglich an. Verpasstes wird nicht nachgeholt.')),
  h('section',{class:'card'},h('h2',{},'Letzte Woche'),ul(A.last_week),h('p',{class:'focus'},h('b',{},'Eine Sache für diese Woche: '),A.focus)),
  h('section',{class:'card'},h('h2',{},'Letzte 30 Tage'),ul(A.month)),
  h('section',{class:'card'},h('h2',{},'Was zusammenhängt'),h('p',{class:'sub'},'Beobachtungen aus 90 Tagen, keine Ursachen.'),ul(A.patterns))]}
// Übungszähler: jeder Tipp wird sofort gespeichert, die Zahl kommt vom Server zurück.
const EX=[['klimmzug','Klimmzüge',[1,3,5]],['liegestuetz','Liegestütze',[1,5,10]],['kniebeuge','Kniebeugen',[1,5,10]]];
let repQ=Promise.resolve();
const lokal=()=>{const t=new Date();return t.getFullYear()+'-'+String(t.getMonth()+1).padStart(2,'0')+'-'+String(t.getDate()).padStart(2,'0')};
function stand(){const t=Math.max(0,...S.sync.map(x=>x.last_ok));if(!t)return h('small',{class:'stand'},S.user.connected?'Noch kein Abruf':'');const d=new Date(t*1e3),n=new Date(),hm=d.toLocaleTimeString('de-DE',{hour:'2-digit',minute:'2-digit'}),g=new Date(n);g.setDate(n.getDate()-1);const same=(a,b)=>a.toDateString()===b.toDateString();const tag=same(d,n)?'':same(d,g)?'gestern ':d.getDate()+'.'+(d.getMonth()+1)+'. ';const alt=n-d>3*36e5;return h('small',{class:'stand'+(S.alarm?' gestoert':alt&&S.user.connected?' alt':''),title:'Zuletzt erfolgreich von Suunto abgerufen. Tagesform fragt etwa stündlich nach.'},'Daten von '+tag+hm)}
let loaded=0;document.addEventListener('visibilitychange',()=>{if(!document.hidden&&onDash&&R&&Date.now()-loaded>3e5){if(sel===R.to||lokal()!==R.to)sel=null;dashboard()}});
function counters(d){const err=h('p',{class:'err',role:'alert'}),rest=d.date===A.date&&(A.feel==='krank'||A.feel==='schmerzen');
 return h('section',{class:'card reps'},h('h2',{},'Zwischendurch'),rest&&h('p',{class:'sub'},'Heute besser pausieren.'),EX.map(([k,t,steps])=>{const num=h('b',{},String(d.reps?.[k]||0)),un=h('button',{class:'ghost','aria-label':'Letzten Tipp bei '+t+' zurücknehmen',disabled:!d.reps?.[k],onclick:()=>tap({undo:true})},'↶');
  const tap=v=>{err.textContent='';if(d.date===R.to&&lokal()!==R.to){sel=null;dashboard();alert('Ein neuer Tag hat begonnen. Bitte noch einmal tippen.');return}repQ=repQ.then(async()=>{try{const x=await api('reps',{date:d.date,kind:k,...v});num.textContent=x.total;un.disabled=!x.total;(d.reps=d.reps||{})[k]=x.total}catch(e){err.textContent='Nicht gespeichert: '+e.message}})};
  return h('div',{class:'rep'},num,h('span',{},t),h('span',{class:'taps'},un,steps.map(x=>h('button',{'aria-label':x+' '+t+' zählen',onclick:()=>tap({n:x})},'+'+x))))}),err)}
const cell=(l,v,u,sub,ex)=>h('div',{class:'cell'},h('span',{class:'cap'},l),h('b',{},n(v),v!=null&&u&&h('i',{},' '+u)),h('small',{},sub),ex&&h('small',{class:'ex'},ex));
const acts=w=>w.length?h('div',{class:'acts'},w.map(x=>h('div',{class:'act'},h('span',{class:'pill'},x.minutes,h('i',{},'min')),h('div',{},h('b',{},x.sport),h('small',{},[x.start.slice(11),EFF[x.effort],x.km?n(x.km)+' km':'',x.hr_avg?'Puls '+x.hr_avg:''].filter(Boolean).join(' · ')))))):h('p',{class:'sub'},'Kein Training aufgezeichnet.');
function stages(z){const all=z.awake_min+z.light_min+z.deep_min+z.rem_min;return h('div',{class:'stages'},[['Wach',z.awake_min,'--dim'],['Leicht',z.light_min,'--s2'],['Tief',z.deep_min,'--s1'],['REM',z.rem_min,'--s3']].map(([l,m,c])=>h('div',{class:'stage'},h('span',{},l),h('span',{class:'bar'},h('span',{style:`width:${m/all*100}%;background:var(${c})`})),h('b',{},Math.round(m/all*100)+' %'),h('span',{},hm(m)))))}
// Aufstehziel: Etappe, Abend und Stand der letzten 7 Nächte.
function plan(){const p=A.sleep_plan;if(!p)return null;const ul=[];
 if(p.wake_spread!=null)ul.push('Aufwachzeiten der letzten 7 Nächte: bis zu '+hm(p.wake_spread)+' auseinander');
 if(p.weekend_shift!=null)ul.push(Math.abs(p.weekend_shift)<30?'Wochenende und Werktage: ähnliche Aufstehzeit':'Am Wochenende im Schnitt '+hm(Math.abs(p.weekend_shift))+(p.weekend_shift>0?' später':' früher')+' auf');
 if(p.efficiency_pct!=null)ul.push('Im Bett geschlafen: '+p.efficiency_pct+' %'+(p.efficiency_pct<85?' – du liegst oft wach':''));
 if(!p.wake_goal)return h('section',{class:'card'},h('h2',{},'Aufstehen'),h('p',{class:'sub'},(p.usual_wake?'Üblich zuletzt: '+p.usual_wake+' Uhr. ':'')+'Leg in den Einstellungen eine Aufstehzeit fest, dann plant Tagesform den Weg dorthin in kleinen Schritten.'),ul.length>0&&h('ul',{},ul.map(x=>h('li',{},x))),h('button',{onclick:()=>settings()},'Aufstehzeit festlegen'));
 return h('section',{class:'card'},h('h2',{},'Aufstehen um '+p.wake_goal+' Uhr'),
  p.wake_step&&h('div',{class:'hero'},h('b',{},p.wake_step),h('span',{},(p.reached?'Ziel erreicht':'Etappe')+' · Licht aus gegen '+p.lights_out)),
  h('p',{},p.text),p.nights>0&&h('p',{class:'sub'},'Bis '+p.wake_goal.replace(/:(\d\d)/,(m,x)=>':'+String(+x+10).padStart(2,'0'))+' Uhr aufgewacht: an '+p.hits+' von '+p.nights+' Morgen'),
  ul.length>0&&h('ul',{},ul.map(x=>h('li',{},x))))}
// Schlaffenster: oben = früher am Abend. Werte = Minuten ab Mittag des Vortags, negativ fürs Achsenbild.
const sinceNoon=t=>{const[a,b]=t.split(':').map(Number);return((a*60+b-720)%1440+1440)%1440};
function windows(D,p){const ok=D.filter(d=>d.sleep);if(!ok.length)return empty();
 const v0=ok.map(d=>sinceNoon(d.sleep.start.slice(11))),v1=ok.map(d=>sinceNoon(d.sleep.end.slice(11))),marks=p?.wake_step?[[sinceNoon(p.wake_step),'--good'],[sinceNoon(p.lights_out),'--mid']]:[];
 let a=Math.floor(Math.min(...v0,...marks.map(m=>m[0]))/60)*60,b=Math.ceil(Math.max(...v1,...marks.map(m=>m[0]))/60)*60;const span=Math.ceil((b-a)/240)*240;b=a+span;
 const{g,x,y,step}=frame(-b,-a,'',D,v=>{const m=((-v+720)%1440+1440)%1440;return Math.floor(m/60)+':'+String(m%60).padStart(2,'0')}),w=Math.max(1.5,Math.min(18,step-3));g.setAttribute('aria-label','Schlafenszeiten je Nacht, Werte in der Tabelle');
 marks.forEach(([m,c])=>g.append(s('line',{x1:L,x2:W,y1:y(-m),y2:y(-m),stroke:`var(${c})`,'stroke-width':2,'stroke-dasharray':'6 4'})));
 D.forEach((d,i)=>{if(!d.sleep)return;const t=y(-sinceNoon(d.sleep.start.slice(11))),e=y(-sinceNoon(d.sleep.end.slice(11)));if(e-t<1)return;g.append(s('rect',{x:x(i)-w/2,y:t,width:w,height:e-t,rx:Math.min(4,w/2),fill:'var(--sleep)'}))});
 hover(g,D,x,step,d=>d.sleep?d.sleep.start.slice(11)+' – '+d.sleep.end.slice(11):'nicht erfasst');return g}
const NAMES={workouts:'Trainings',sleep:'Schlaf',recovery:'Erholung',activity:'Aktivität'};
const table=(hd,rows)=>h('div',{class:'scroll',tabindex:0},h('table',{},h('thead',{},h('tr',{},hd.map(x=>h('th',{scope:'col'},x)))),h('tbody',{},rows.map(r=>h('tr',{},r.map(x=>h('td',{},String(x))))))));
const chartCard=(t,sub,c,leg,tb)=>h('section',{class:'card'},h('h2',{},t),h('p',{class:'sub'},sub),c,leg&&h('div',{class:'legend'},leg.map(([l,v])=>h('span',{},h('i',{style:'background:var('+v+')'}),l))),tb&&h('details',{},h('summary',{},'Als Tabelle'),tb));

let W=620;const H=200,L=44,B=24,T=10;
// Zeichenbreite = echte Kartenbreite, damit Beschriftungen überall 12 px bleiben.
const cs=()=>{const c=getComputedStyle(root);return root.clientWidth-parseFloat(c.paddingLeft)-parseFloat(c.paddingRight)};
const full=f=>{W=Math.max(240,cs()-32);return f()},half=f=>innerWidth<=700?full(f):(W=Math.max(240,(cs()-12)/2-32),f());
function nice(m){if(m<=0)return 1;const p=10**Math.floor(Math.log10(m));return[1,2,2.5,5,10].map(x=>x*p).find(x=>x>=m)}
function frame(lo,hi,unit,D,fmt){const g=s('svg',{class:'chart',viewBox:`0 0 ${W} ${H}`,role:'img'}),y=v=>T+(1-(v-lo)/(hi-lo))*(H-T-B);
 for(let i=0;i<=4;i++){const v=lo+(hi-lo)*i/4;g.append(s('line',{x1:L,x2:W,y1:y(v),y2:y(v),stroke:`var(${i?'--grid':'--axis'})`}),s('text',{x:L-6,y:y(v)+4,'text-anchor':'end'},(fmt||n)(v)))}
 const step=(W-L)/D.length,x=i=>L+step*(i+.5),every=Math.ceil(D.length/Math.max(3,Math.floor((W-L)/85)));
 D.forEach((d,i)=>{if((D.length-1-i)%every===0)g.append(s('text',{x:x(i),y:H-4,'text-anchor':'middle'},d.date.includes('W')?'KW '+d.date.slice(-2):dm(d.date)))});return{g,x,y,step}}
function hover(g,D,x,step,text){const W0=W;const r=s('rect',{x:L,y:0,width:W-L,height:H,fill:'transparent'}),c=s('line',{y1:T,y2:H-B,stroke:'var(--muted)',visibility:'hidden'});
 const mv=e=>{const b=g.getBoundingClientRect(),i=Math.max(0,Math.min(D.length-1,Math.floor(((e.clientX-b.left)/b.width*W0-L)/step)));c.setAttribute('x1',x(i));c.setAttribute('x2',x(i));c.setAttribute('visibility','visible');tip.textContent=(D[i].date.includes('W')?'KW '+D[i].date.slice(-2):dm(D[i].date))+'\n'+text(D[i]);tip.hidden=false;tip.style.left=Math.max(8,Math.min(innerWidth-tip.offsetWidth-8,e.clientX+14))+'px';tip.style.top=Math.max(8,e.clientY-tip.offsetHeight-12)+'px'};
 r.addEventListener('pointermove',mv);r.addEventListener('pointerdown',mv);r.addEventListener('pointerleave',()=>{tip.hidden=true;c.setAttribute('visibility','hidden')});g.append(c,r)}
const empty=()=>h('p',{class:'sub'},'Keine Daten im Zeitraum.');
function bars(D,keys,get,f,unit,color){const tot=D.map(d=>{const o=get(d);return o?keys.reduce((a,k)=>a+f(o[k[0]]||0),0):null});if(!tot.some(v=>v!=null))return empty();
 let hi=Math.max(...tot.map(v=>v||0));hi=unit==='h'?Math.max(8,Math.ceil(hi/4)*4):unit==='%'?100:Math.max(4,Math.ceil(nice(hi)/4)*4);
 const{g,x,y,step}=frame(0,hi,unit,D),w=Math.max(1.5,Math.min(24,step-2));g.setAttribute('aria-label',keys.map(k=>k[1]).join(', ')+' je Zeitabschnitt, Werte in der Tabelle');
 D.forEach((d,i)=>{const o=get(d);if(!o)return;let acc=0;keys.forEach((k,j)=>{const v=f(o[k[0]]||0);if(v<=0)return;const y1=y(acc),y2=y(acc+v)+(j<keys.length-1?2:0),lastSeg=j===keys.length-1,r=lastSeg?Math.min(4,w/2,Math.max(0,y1-y2)):0;acc+=v;if(y1-y2<.5)return;
  g.append(s('path',{fill:`var(${(color&&color(d))||k[2]})`,d:`M${x(i)-w/2} ${y1}V${y2+r}q0 ${-r} ${r} ${-r}H${x(i)+w/2-r}q${r} 0 ${r} ${r}V${y1}Z`}))})});
 hover(g,D,x,step,d=>{const o=get(d);if(!o)return'nicht erfasst';return keys.map(k=>k[1]+': '+(unit==='h'?hm(o[k[0]]):n(o[k[0]]))).join('\n')+(d.wear_hours!=null&&keys[0][0]==='steps'?'\nTragezeit '+n(d.wear_hours)+' h':'')});return g}
function line(D,get,unit,lo,hi){const v=D.map(get),ok=v.filter(a=>a!=null);if(!ok.length)return empty();if(lo==null){const a=Math.min(...ok),b=Math.max(...ok);lo=Math.max(0,Math.floor((a-4)/4)*4);hi=Math.ceil((b+4)/4)*4}
 const{g,x,y,step}=frame(lo,hi,unit,D);g.setAttribute('aria-label','Verlauf in '+unit);let p='';v.forEach((a,i)=>{if(a!=null)p+=(i&&v[i-1]!=null?'L':'M')+x(i)+' '+y(a)});
 g.append(s('path',{d:p,fill:'none',stroke:'var(--sleep)','stroke-width':2,'stroke-linejoin':'round'}));v.forEach((a,i)=>{if(a!=null)g.append(s('circle',{cx:x(i),cy:y(a),r:4,fill:'var(--sleep)',stroke:'var(--surface)','stroke-width':step<8?0:2}))});
 hover(g,D,x,step,d=>get(d)==null?'nicht erfasst':n(get(d))+' '+unit);return g}

async function settings(first){onDash=false;const u=S.user,connectBox=h('div',{class:'card'},h('h2',{},u.connected?'Suunto ist verbunden':'Mit Suunto verbinden'));
 if(u.connected)connectBox.append(h('ul',{},S.sync.map(x=>h('li',{},NAMES[x.stream]+': '+(x.error||'zuletzt '+unix(x.last_ok))))),h('div',{class:'row'},h('button',{onclick:async()=>{if(confirm('Verbindung trennen? Vorhandene Daten bleiben erhalten.')){await api('suunto/disconnect',{});start()}}},'Verbindung trennen')));
 else connectBox.append(h('p',{class:'sub'},'Nutze dein eigenes Suunto-Konto. Das Passwort wird einmalig an Suunto weitergegeben und nicht gespeichert. Der Zugang ist inoffiziell und kann gegen die Suunto-Nutzungsbedingungen verstoßen.'),form([['email','Suunto-E-Mail','email','off'],['password','Suunto-Passwort','password','off']],'Verbinden',async v=>{await api('suunto/connect',v);show(h('div',{class:'card auth'},h('h2',{},'Verbunden'),h('p',{},'Der erste Abruf läuft und kann einige Minuten dauern.'),h('button',{class:'main',onclick:dashboard},'Zum Dashboard')))}));
 const lumo=h('div',{class:'card'},h('h2',{},'Zugang für Lumo'),h('p',{class:'sub'},'Nur lesend und nur für deine Daten. In Lumo Desktop als entfernten MCP-Server eintragen.'),h('code',{},location.origin+'/mcp'));
 const tl=h('div'),out=h('div');const load=async()=>{const t=await api('tokens');tl.replaceChildren(...t.map(x=>h('div',{class:'row'},x.label+' · genutzt '+unix(x.last_used),h('button',{class:'danger',onclick:async()=>{await api('tokens/'+x.id,undefined,'DELETE');load()}},'Widerrufen'))))};
 lumo.append(tl,h('button',{onclick:async()=>{const t=await api('tokens',{Label:'Lumo'});out.replaceChildren(h('p',{class:'sub'},'Header für Lumo, wird nur jetzt angezeigt:'),h('code',{},'Authorization: Bearer '+t.token));load()}},'Neues Token erstellen'),out);
 const goalBox=h('div',{class:'card'},h('h2',{},'Schlaf'),h('p',{class:'sub'},'Die Schlafdauer füllt den Schlafring. Mit einer Aufstehzeit plant Tagesform Etappen dorthin und sagt dir, wann abends das Licht ausgehen sollte.'),
  h('label',{},'Schlafdauer pro Nacht',h('select',{onchange:async e=>{try{await api('goal',{minutes:+e.target.value});u.sleep_goal=+e.target.value}catch(x){alert(x.message)}}},[...Array(15)].map((_,i)=>300+i*30).map(m=>h('option',{value:m,selected:m===u.sleep_goal},hm(m))))),
  h('label',{},'Aufstehen um',h('select',{onchange:async e=>{try{await api('wake',{minutes:+e.target.value});u.wake_goal=+e.target.value}catch(x){alert(x.message)}}},[[-1,'Kein Ziel'],...[...Array(29)].map((_,i)=>180+i*15).map(m=>[m,Math.floor(m/60)+':'+String(m%60).padStart(2,'0')+' Uhr'])].map(([m,t])=>h('option',{value:m,selected:m===(u.wake_goal??-1)},t)))));
 const recBox=h('div',{class:'card'},h('h2',{},'Empfehlungen'),!u.admin&&u.group==='jugend'?h('p',{class:'sub'},'Eingestellt für unter 18 Jahre.'):h('label',{},'Altersgruppe',h('select',{onchange:async e=>{try{await api('profile',{group:e.target.value});u.group=e.target.value;settings()}catch(x){alert(x.message)}}},[['','Bitte wählen'],['erwachsen','Erwachsen'],['jugend','Unter 18']].map(([k,t])=>h('option',{value:k,disabled:!k,selected:k===u.group},t)))),
  u.group==='erwachsen'&&h('label',{},'Trainingstage pro Woche',h('select',{onchange:async e=>{try{await api('profile',{traindays:+e.target.value});u.train_days=+e.target.value}catch(x){alert(x.message)}}},[[2,'2'],[3,'3, ein vierter ist freiwillig'],[4,'4']].map(([k,t])=>h('option',{value:k,selected:k===u.train_days},t)))));
 const parts=[head('Einstellungen',true),connectBox,recBox,goalBox,lumo];
 if(u.admin){const ul=h('div'),io=h('div'),box=h('div',{class:'card'},h('h2',{},'Familie'),h('p',{class:'sub'},'Jede Person hat ein eigenes Konto und sieht nur eigene Daten. Links gelten 7 Tage und einmal.'));
  const link=async reset=>{const c=await api('invites',{Reset:reset});io.replaceChildren(h('p',{class:'sub'},reset?'Link zum Zurücksetzen des Passworts:':'Einladungslink:'),h('code',{},location.origin+'/#einladung='+c.code))};
  api('users').then(x=>ul.replaceChildren(...x.map(p=>h('div',{class:'row'},p.name+(p.self?' (du)':''),!p.self&&h('select',{'aria-label':'Altersgruppe von '+p.name,onchange:async e=>{try{await api('profile',{id:p.id,group:e.target.value})}catch(x){alert(x.message)}}},[['','Alter?'],['erwachsen','Erwachsen'],['jugend','Unter 18']].map(([k,t])=>h('option',{value:k,disabled:!k,selected:k===p.group},t)))||'',!p.self&&h('button',{onclick:()=>link(p.id)},'Passwort-Link')||'')))).catch(()=>{});
  box.append(ul,h('button',{class:'main',onclick:()=>link(null)},'Person einladen'),io);parts.push(box)}
 parts.push(h('div',{class:'card'},h('h2',{},'Konto'),h('h3',{},'Passwort ändern'),form([['old','Bisheriges Passwort','password','current-password'],['new','Neues Passwort','password','new-password',PWH]],'Passwort ändern',async v=>{await api('password',v);alert('Passwort geändert. Andere Geräte wurden abgemeldet.')},''),
  h('details',{},h('summary',{},'Daten oder Konto löschen'),h('h3',{},'Nur Gesundheitsdaten löschen'),form([['password','Passwort','password','current-password']],'Daten endgültig löschen',async v=>{if(confirm('Alle deine Gesundheitsdaten hier endgültig löschen?')){await api('suunto/disconnect',{wipe:true,...v});start()}},'danger'),h('h3',{},'Konto löschen'),form([['password','Passwort','password','current-password']],'Konto endgültig löschen',async v=>{if(confirm('Konto und alle Daten endgültig löschen?')){await api('account/delete',v);start()}},'danger')),
  h('div',{class:'row'},h('button',{onclick:async()=>{await api('logout',{});start()}},'Abmelden'))));
 show(parts);load().catch(()=>{})}
let rw=innerWidth,rt;addEventListener('resize',()=>{if(innerWidth===rw)return;rw=innerWidth;clearTimeout(rt);rt=setTimeout(()=>{if(onDash&&R)render()},250)});
start();
