/* Knightfall opening trainer: Learn, Practice, Drill, Time, Puzzles and Arena, plus the opening library.
   Every mode uses the same opening database (openings-data.js) and the same saved progress, so a move you
   learn in Learn mode comes back in Practice, counts in Drill and Time, and is checked in Arena games.
   It plugs into the main page the same way lessons and puzzles do: a session is S.tut={kind:'ot',...}. */
(function(){
'use strict';
const D=window.OT_DATA;if(!D)return;
const el=id=>document.getElementById(id);
const NORM=s=>String(s).replace(/[+#!?]/g,'');
const MIN=60e3,HR=36e5,DAY=864e5;
const OPS=D.openings,OPI={};OPS.forEach(o=>OPI[o.id]=o);
const PZ=D.puzzles||[],PZI={};PZ.forEach(p=>PZI[p.id]=p);
const THEMES={fork:'Fork',pin:'Pin',disc:'Discovered attack',trap:'Trapped piece',mate:'Checkmate',combo:'Combination',between:'In-between move',hanging:'Loose piece',deflect:'Deflection'};
const LEVELS=[{id:'beg',name:'Beginner',elo:800,follow:.75,txt:'Makes casual mistakes'},{id:'club',name:'Club',elo:1250,follow:.8,txt:'A solid club player'},
  {id:'strong',name:'Strong',elo:1650,follow:.9,txt:'Punishes loose moves'},{id:'expert',name:'Expert',elo:2100,follow:.95,txt:'Knows the theory too'}];
const MODE_NAME={learn:'Learn',practice:'Practice',drill:'Drill',time:'Time',puz:'Puzzle',arena:'Arena',view:'Explore'};
const sqIdx=s=>(8-(+s[1]))*8+'abcdefgh'.indexOf(s[0]);
const noteOf=n=>!n?{t:''}:typeof n==='string'?{t:n}:n;
const sideWord=c=>c==='w'?'White':'Black';
const pct=(a,b)=>b?Math.round(100*a/b):0;
const rnd=a=>a[Math.floor(Math.random()*a.length)];
const h=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function ago(t){const d=t-Date.now();if(d<=0)return'now';if(d<HR)return'in '+Math.max(1,Math.round(d/MIN))+' min';if(d<DAY)return'in '+Math.round(d/HR)+' h';const n=Math.round(d/DAY);return'in '+n+' day'+(n>1?'s':'');}

/* ================= database: positions, the move tree and notes ================= */
let READY=false;
function withTemp(fn){const g=G,w=WALLS,r=REVP;try{return fn();}finally{G=g;WALLS=w;REVP=r;}}
function findSan(s,lm){lm=lm||legal(false);const n=NORM(s);return lm.find(m=>NORM(san(m,lm))===n)||null;}
const pathOf=(sans,k)=>sans.slice(0,k).map(NORM).join(' ');
function prep(){
  if(READY)return;READY=true;
  withTemp(()=>{
    for(const o of OPS){
      o.tree={};o.lineById={};o.myPar=o.side==='w'?0:1;
      (o.mistakes||[]).forEach(x=>{x.atN=x.at.split(' ').map(NORM).join(' ');});
      for(const L of o.lines){
        L.op=o;o.lineById[L.id]=L;resetPos();L.sans=[];L.mv=[];L.boards=[G.b.slice()];
        for(let i=0;i<L.seq.length;i++){
          const lm=legal(false),m=findSan(L.seq[i][0],lm);
          if(!m){console.warn('Opening trainer: bad move',o.id,L.id,i,L.seq[i][0]);L.seq=L.seq.slice(0,i);break;}
          L.sans.push(san(m,lm));L.mv.push({from:m.from,to:m.to});make(m);L.boards.push(G.b.slice());
        }
        L.sans.forEach((s,i)=>{const p=pathOf(L.sans,i),T=o.tree[p]||(o.tree[p]={}),N=T[NORM(s)]||(T[NORM(s)]={san:s,note:null,lines:[]});
          if(L.seq[i][1]&&!N.note)N.note=L.seq[i][1];N.lines.push(L.id);});
      }
      for(const L of o.lines)L.notes=L.sans.map((s,i)=>noteOf(L.seq[i][1]||o.tree[pathOf(L.sans,i)][NORM(s)].note));
    }
    for(const P of PZ){
      resetPos();P.ok=true;
      for(const s of P.pre.split(' ')){const lm=legal(false),m=findSan(s,lm);if(!m){P.ok=false;break;}make(m);}
      if(!P.ok){console.warn('Opening trainer: bad puzzle',P.id);continue;}
      P.side=G.w?'w':'b';P.preSans=[];P.board=G.b.slice();
      P.solSans=[];for(const s of P.sol){const lm=legal(false),m=findSan(s,lm);if(!m){P.ok=false;break;}P.solSans.push(san(m,lm));make(m);}
      if(!P.ok)console.warn('Opening trainer: bad puzzle solution',P.id);
    }
  });
  for(const P of PZ)if(P.ok){const pre=P.pre.split(' ');P.preArr=pre;}
}
const myPly=(o,i)=>i%2===o.myPar;
const keyAt=(L,i)=>pathOf(L.sans,i)+'>'+NORM(L.sans[i]);
const myPlies=L=>L.sans.map((_,i)=>i).filter(i=>myPly(L.op,i));
const lineName=(o,ids)=>{const n=[...new Set(ids)].map(id=>o.lineById[id].name);return n.length>2?n.slice(0,2).join(', ')+' and others':n.join(' / ');};
const linesThrough=(o,path)=>o.lines.filter(L=>pathOf(L.sans,path?path.split(' ').length:0)===path&&L.sans.length>(path?path.split(' ').length:0));

/* ================= saved progress (synced with the account like the rest of Knightfall) ================= */
const GKEY='cc_otGuest';let PR=null,PRns='?';
function loadP(){
  let p=null;
  const guest=()=>{try{return JSON.parse(localStorage.getItem(GKEY)||'null');}catch(e){return null;}};
  if(store.ns){p=store.get('openings',null);if(!p||!p.op){const g=guest();if(g&&g.op){p=g;store.set('openings',p);}}}
  else p=guest();
  if(!p||typeof p!=='object'||!p.op)p={v:1,op:{}};
  p.st=p.st||{c:0,w:0};p.drill=p.drill||{};p.time=p.time||{};p.arena=p.arena||{g:0,w:0,d:0,l:0,bk:0,bkOk:0};
  return p;
}
function prog(fresh){if(fresh||!PR||PRns!==store.ns){PR=loadP();PRns=store.ns;}return PR;}
function saveP(){const p=prog();p.t=Date.now();if(store.ns)store.set('openings',p);else try{localStorage.setItem(GKEY,JSON.stringify(p));}catch(e){}}
function OPP(id){const p=prog(),x=p.op[id]||(p.op[id]={});x.seen=x.seen||{};x.learned=x.learned||{};x.cards=x.cards||{};x.puz=x.puz||{};return x;}
window.OTmerge=function(a,b){ // two saved copies (this device, the account): keep the best of both
  if(!a||!a.op)return b;if(!b||!b.op)return a;
  const out=JSON.parse(JSON.stringify(b));
  for(const id in a.op){const A=a.op[id]||{};let B=out.op[id];if(!B){out.op[id]=A;continue;}
    B.seen=Object.assign({},A.seen,B.seen);B.learned=Object.assign({},A.learned,B.learned);B.puz=Object.assign({},A.puz,B.puz);B.cards=B.cards||{};
    for(const k in A.cards||{}){const x=A.cards[k],y=B.cards[k];if(!y||(x.t||0)>(y.t||0))B.cards[k]=x;}}
  const mx=(x,y)=>{const o=Object.assign({},x||{});for(const k in y||{})o[k]=typeof y[k]==='number'?Math.max(y[k],o[k]||0):(o[k]==null?y[k]:o[k]);return o;};
  for(const k of['drill','time']){out[k]=out[k]||{};for(const s in a[k]||{})out[k][s]=mx(out[k][s],a[k][s]);}
  out.arena=mx(out.arena,a.arena);out.st=mx(out.st,a.st);out.t=Math.max(a.t||0,b.t||0);
  return out;
};

/* spaced repetition: one card per move you have to find. Right answers push the next review further away
   (10 minutes, a day, then longer each time); a wrong answer brings the move back within a minute and makes it come back more often */
function cardOf(op,key){const c=OPP(op).cards;return c[key]||(c[key]={r:0,l:0,e:2.5,i:0,d:0,c:0,w:0,t:0});}
function grade(op,key,ok){
  const C=cardOf(op,key),now=Date.now(),p=prog();
  if(ok){C.c++;if(C.d<=now||C.r===0){C.i=C.r===0?10*MIN:C.r===1?DAY:Math.round(C.i*C.e);C.r++;C.e=Math.min(3,C.e+.05);C.d=now+C.i;}p.st.c++;}
  else{C.w++;C.l++;C.r=0;C.e=Math.max(1.3,C.e-.2);C.i=MIN;C.d=now+MIN;p.st.w++;}
  C.t=now;
}
function lineStat(L){
  const P=OPP(L.op.id),now=Date.now(),ks=myPlies(L).map(i=>keyAt(L,i));let due=0,known=0,weak=0,next=Infinity,miss=0;
  for(const k of ks){const c=P.cards[k];if(!c)continue;if(c.d<=now)due++;else next=Math.min(next,c.d);if(c.r>=2)known++;weak+=c.w*2+c.l-c.c*.3;miss+=c.w;}
  return{learned:!!P.learned[L.id],seen:!!P.seen[L.id],due:P.learned[L.id]?due:0,n:ks.length,known,weak,next,miss};
}
function opStat(o){
  const P=OPP(o.id),keys=new Set();o.lines.forEach(L=>myPlies(L).forEach(i=>keys.add(keyAt(L,i))));
  let known=0,due=0;const now=Date.now();for(const k of keys){const c=P.cards[k];if(c&&c.r>=2)known++;}
  const learned=o.lines.filter(L=>P.learned[L.id]).length;o.lines.forEach(L=>{due+=lineStat(L).due;});
  const pz=PZ.filter(x=>x.op===o.id&&x.ok),solved=pz.filter(x=>P.puz[x.id]&&P.puz[x.id].s).length;
  return{learned,lines:o.lines.length,known,moves:keys.size,due,pz:pz.length,solved,seen:o.lines.filter(L=>P.seen[L.id]).length};
}
function allDue(){prep();let n=0;OPS.forEach(o=>o.lines.forEach(L=>{n+=lineStat(L).due;}));return n;}

/* ================= board helpers ================= */
function boardFor(side){
  startGame('w','friend','casual');
  S.autoFlip=false;S.chat=null;S.human=side;S.flip=side==='b';S.names={w:side==='w'?meName():'Opponent',b:side==='b'?meName():'Opponent'};
}
function silent(m,lm){
  const sn=san(m,lm||legal(false));if(!S.hist.length)S.startState=snapState();
  make(m);S.hist.push({m,san:sn,snap:snapState(),chk:inCheck(G.w)?(G.w?G.kw:G.kb):-1});S.keys.push(posKey());S.last=m;return sn;
}
function setTo(sans){
  resetPos();S.hist=[];S.keys=[posKey()];S.last=null;S.startState=snapState();
  for(const s of sans){const lm=legal(false),m=findSan(s,lm);if(!m)break;silent(m,lm);}
  S.sel=null;S.targets=[];S.hint=null;S.coach=null;S.opening=null;S.legal=legal(false);S.busy=false;S.view=null;S.evalW=0;
}
const curPath=()=>S.hist.map(x=>NORM(x.san)).join(' ');
const curSans=()=>S.hist.map(x=>x.san);
function live(T){return S.tut===T;}
function oppPlay(T,mv,then,delay,dur){ // the opponent's move, animated, then carry on
  S.busy=true;render();
  setTimeout(()=>{if(!live(T))return;const lm=legal(false),m=typeof mv==='string'?findSan(mv,lm):mv;if(!m){S.busy=false;render();return;}
    animateMove(m,dur||430,()=>{if(!live(T))return;const sn=san(m,lm);doMove(m,sn,{});S.opening=null;S.busy=false;S.legal=legal(false);S.sel=null;S.targets=[];then(m,sn);});},delay==null?350:delay);
}
function showWrong(T,m,lm,back){ // put the wrong move on the board for a moment, then take it back
  const sn=san(m,lm);doMove(m,sn,{});S.opening=null;S.busy=true;render();
  setTimeout(()=>{if(!live(T))return;setTo(back);back2(T);},1150);
}
function back2(T){S.human=T.side||S.human;render();}
function hl(note,extra){ // board highlights for a note: key squares, danger squares, arrows
  const n=noteOf(note),H={sq:[],ar:[]};
  if(n.s)n.s.split(/\s+/).filter(Boolean).forEach(x=>H.sq.push({i:sqIdx(x),c:'g'}));
  if(n.r)n.r.split(/\s+/).filter(Boolean).forEach(x=>H.sq.push({i:sqIdx(x),c:'r'}));
  if(n.a)n.a.split(/\s+/).filter(Boolean).forEach(x=>H.ar.push({from:sqIdx(x.slice(0,2)),to:sqIdx(x.slice(2,4)),col:'#5aa9ff'}));
  if(extra)H.ar.unshift(extra);
  return H;
}
const moveArrow=(L,i)=>({from:L.mv[i].from,to:L.mv[i].to,col:'#4fbf5a'});
// moves are spelled out as squares ("g1 → f3") instead of arrows on the board
const SQN=i=>'abcdefgh'[i&7]+(8-(i>>3));
const coTxt=(f,t)=>`<span class="ot-co">${SQN(f)} → ${SQN(t)}</span>`;
const coL=(L,i)=>coTxt(L.mv[i].from,L.mv[i].to);
const coSan=(s,lm)=>{const m=findSan(s,lm||legal(false));return m?coTxt(m.from,m.to):'';};
function whyWrong(o,path,m,lm,expSan){ // explain a move that isn't the one we're looking for
  const sn=san(m,lm),n=NORM(sn),node=o&&o.tree[path];
  if(node&&node[n])return{alt:true,text:`<b>${sn}</b> is a good move too: it's the <b>${h(lineName(o,node[n].lines))}</b> line. Right now we're practising a different line.`};
  const mk=o&&(o.mistakes||[]).find(x=>x.atN===path&&NORM(x.bad)===n);
  if(mk)return{text:mk.why};
  let t='';
  try{
    const a=moveScore(m),em=expSan?findSan(expSan,lm):null,b=em?moveScore(em):a;
    make(m);let r=null,rs='',mate=false;const rl=legal(false);
    if(rl.length){r=searchRoot(2,0).move;if(r){rs=san(r,rl);make(r);mate=inCheck(G.w)&&!legal(false).length;unmake(r);}}
    unmake(m);
    if(mate)t=`That allows <b>${rs}</b>, which is checkmate.`;
    else if(r&&r.cap&&VAL[up(r.cap)]>=300&&b-a>=150)t=`Then <b>${rs}</b> wins your ${pieceName(r.cap)}.`;
    else if(b-a>=200)t=`That gives away too much: it loses about ${Math.round((b-a)/100)} pawns' worth compared with the book move.`;
    else if(b-a>=70)t=`<b>${sn}</b> is playable, but it's weaker than the book move and loses the thread of the opening.`;
  }catch(e){}
  return{text:t||(o?`<b>${sn}</b> is a reasonable move, but it leads away from the ${h(o.name)}.`:`<b>${sn}</b> isn't the strongest move here.`)};
}
function progressDots(T,L){const ps=myPlies(L);return`<div class="ot-dots">${ps.map(i=>`<i class="${i<T.ply?(T.miss&&T.miss[i]?'no':'ok'):i===T.ply?'cur':''}"></i>`).join('')}</div>`;}
function ctrl(btns){return`<div class="tut-ctrl ot-ctrl">${btns.filter(Boolean).map(b=>`<button${b.go?' class="go"':''} data-ot="${b.a}"${b.o?` data-o="${b.o}"`:''}${b.l?` data-l="${b.l}"`:''}>${b.t}</button>`).join('')}</div>`;}
function fbHTML(T){return T.fb?`<div class="tut-fb ${T.fbm||''}">${T.fb}</div>`:'';}
function oppHTML(T,L){if(T.oppAt==null)return'';const i=T.oppAt,n=L?L.notes[i]:null;return`<div class="ot-opp"><b>${sideWord(i%2?'b':'w')} played ${h(S.hist[i]?S.hist[i].san:L.sans[i])}.</b> ${n&&n.t?h(n.t):''}</div>`;}
function setCard(title,text){S.card={q:null,title,text};}

/* ================= LEARN: guided pass with notes, then the same line from memory ================= */
function startLearn(opId,lineId,phase,acad){
  prep();prog(true);const o=OPI[opId],L=o&&o.lineById[lineId];if(!L)return;
  boardFor(o.side);const T={kind:'ot',mode:'learn',op:o.id,line:L.id,side:o.side,phase:phase||'guide',acad:!!acad,ply:0,miss:{},fails:0,fb:'',oppAt:null};
  S.tut=T;setTo([]);sfx('start');learnStep(T);
}
function learnStep(T){
  const o=OPI[T.op],L=o.lineById[T.line];
  if(T.ply>=L.sans.length)return learnDone(T);
  if(!myPly(o,T.ply)){const i=T.ply;T.hl=null;learnCard(T,'wait');
    oppPlay(T,L.sans[i],()=>{T.oppAt=i;T.ply++;learnStep(T);},T.ply?650:500);return;}
  T.fails=0;learnCard(T);render();
}
function learnCard(T,state){
  const o=OPI[T.op],L=o.lineById[T.line],i=T.ply,n=L.notes[i]||{t:''},guide=T.phase==='guide';
  const oppN=T.oppAt!=null?L.notes[T.oppAt]:null;
  if(state!=='wait')T.hl=guide?hl(n,moveArrow(L,i)):(oppN?hl(oppN):null);
  const head=`${ic('cap')} ${guide?'Learn':'From memory'} · ${h(o.name)} <small>· ${h(L.name)}</small>`;
  const txt=state==='wait'?`<div class="tut-txt">${sideWord(o.side==='w'?'b':'w')} is about to move…</div>`
    :guide?`<div class="tut-txt">Play <b>${h(L.sans[i])}</b> ${coL(L,i)}. ${h(n.t)}</div>`
    :`<div class="tut-txt">${T.acad?`Find the next move of the ${h(o.name)} (${h(L.name)}).`:`Your move: what does the ${h(L.name)} play here?`}${T.fails?` <i>(Hint shows the move.)</i>`:''}</div>`;
  setCard(head,`${progressDots(T,L)}${fbHTML(T)}${oppHTML(T,L)}${txt}${ctrl([{a:'hint',t:HINT_ICO+' Hint'},{a:'restart',t:'↺ Restart line'},backBtn(T,o)])}`);
}
const backBtn=(T,o)=>T&&T.acad?{a:'acadback',t:'☰ Academy'}:{a:'lib',o:o.id,t:'☰ Library'};
function learnMove(T,m){
  const o=OPI[T.op],L=o.lineById[T.line],i=T.ply,lm=S.legal,exp=L.sans[i];
  if(NORM(san(m,lm))===NORM(exp)){
    const n=L.notes[i];doMove(m,san(m,lm),{});S.opening=null;
    if(T.phase==='recall'&&!T.miss[i])sfx('good');
    T.fb=`${ic('check')} <b>${h(exp)}</b>${T.phase==='recall'&&n.t?': '+h(n.t):T.phase==='guide'?' Good.':''}`;T.fbm='good';T.oppAt=null;
    T.hl=T.phase==='recall'?hl(n):null;T.ply++;S.legal=legal(false);
    if(T.ply>=L.sans.length)return learnDone(T);
    learnCard(T,'wait');render();learnStep(T);return;
  }
  const W=whyWrong(o,pathOf(L.sans,i),m,lm,exp);sfx('wrong');
  if(!W.alt){T.miss[i]=true;T.fails++;}
  T.fb=`${ic('x')} ${W.text} ${W.alt?'':`The move here is <b>${h(exp)}</b> ${coL(L,i)}.`}`;T.fbm='bad';
  if(T.phase==='recall'&&!W.alt){T.hl=hl(L.notes[i],moveArrow(L,i));T.fb+=` ${h(L.notes[i].t||'')}`;}
  showWrong(T,m,lm,L.sans.slice(0,i));learnCard(T);S.busy=true;render();
}
function learnDone(T){
  const o=OPI[T.op],L=o.lineById[T.line],P=OPP(o.id),now=Date.now();T.done=true;T.hl=null;S.busy=true;
  const ps=myPlies(L),right=ps.filter(i=>!T.miss[i]).length;
  if(T.phase==='guide'){
    P.seen[L.id]=P.seen[L.id]||now;saveP();sfx('good');
    setCard(`${ic('check')} You played through the ${h(L.name)}`,`<div class="tut-txt">Now play it again <b>from memory</b>. No guide this time; that's what makes it stick. Get the whole line right and it's added to your reviews.</div>${ctrl([{a:'recall',o:o.id,l:L.id,t:'Play it from memory →',go:1},{a:'learn',o:o.id,l:L.id,t:'↺ Show me again'},{a:'lib',o:o.id,t:'☰ Library'}])}`);
  }else{
    const first=!P.learned[L.id];P.learned[L.id]=P.learned[L.id]||now;P.seen[L.id]=P.seen[L.id]||now;
    ps.forEach(i=>grade(o.id,keyAt(L,i),!T.miss[i]));saveP();sfx('solved');
    const nx=o.lines.find(x=>!P.learned[x.id]);
    setCard(`${ic('star')} ${first?'Line learned':'Line reviewed'}: ${h(L.name)}`,`<div class="tut-txt">You found <b>${right} of ${ps.length}</b> moves from memory.${right<ps.length?' The ones you missed will come back sooner.':''} This line now comes back in <b>Practice</b>, spaced out further each time you get it right.</div>
      ${ctrl(T.acad?[nx?{a:'acad',o:o.id,l:nx.id,t:`Next: ${h(nx.name)} →`,go:1}:{a:'acadback',t:'Back to the Academy',go:1},{a:'acad',o:o.id,l:L.id,t:'↺ Again'},nx?backBtn(T,o):null]
        :[nx?{a:'learn',o:o.id,l:nx.id,t:`Next: ${h(nx.name)} →`,go:1}:{a:'drill',o:o.id,t:'Drill this opening →',go:1},{a:'recall',o:o.id,l:L.id,t:'↺ Again'},{a:'lib',o:o.id,t:'☰ Library'}])}`);
  }
  render();
}

/* ================= PRACTICE: spaced-repetition reviews of learned lines ================= */
function practiceQueue(scope,weakOnly){
  prep();const out=[];
  for(const o of OPS){if(scope&&scope!=='all'&&scope!==o.id)continue;
    for(const L of o.lines){const st=lineStat(L);if(!st.learned)continue;
      const P=OPP(o.id),now=Date.now(),ps=myPlies(L);
      const dueIdx=ps.find(i=>{const c=P.cards[keyAt(L,i)];return!c||c.d<=now;});
      const weakIdx=ps.slice().sort((a,b)=>{const ca=P.cards[keyAt(L,a)]||{},cb=P.cards[keyAt(L,b)]||{};return((cb.w||0)*2+(cb.l||0)-(cb.c||0)*.3)-((ca.w||0)*2+(ca.l||0)-(ca.c||0)*.3);})[0];
      if(weakOnly){if(st.weak>0||st.miss>0)out.push({op:o.id,line:L.id,start:Math.max(0,weakIdx-2),score:st.weak});}
      else if(st.due)out.push({op:o.id,line:L.id,start:Math.max(0,dueIdx-2),score:st.due*10+st.weak});
    }}
  out.sort((a,b)=>b.score-a.score);
  return out.slice(0,6);
}
function startPractice(scope,weak){
prog(true);  const q=practiceQueue(scope,weak);
  if(!q.length){openLib(scope&&scope!=='all'?{page:'op',id:scope}:{page:'hub'},weak?'Nothing weak to practise yet. Learn a line first, or come back after a few reviews.':'Nothing is due right now. Every learned line is up to date.');return;}
  const T={kind:'ot',mode:'practice',scope,queue:q,qi:0,ok:0,bad:0,req:{},side:'w'};
  practiceLine(T);
}
function practiceLine(T){
  const it=T.queue[T.qi],o=OPI[it.op],L=o.lineById[it.line];
  boardFor(o.side);T.side=o.side;S.tut=T;T.cur=it;T.ply=it.start;T.miss={};T.fb='';T.oppAt=null;T.done=false;T.hl=null;
  setTo(L.sans.slice(0,it.start));if(T.qi===0)sfx('start');practiceStep(T);
}
function practiceStep(T){
  const o=OPI[T.cur.op],L=o.lineById[T.cur.line];
  if(T.ply>=L.sans.length)return practiceLineDone(T);
  if(!myPly(o,T.ply)){const i=T.ply;practiceCard(T,true);oppPlay(T,L.sans[i],()=>{T.oppAt=i;T.ply++;practiceStep(T);});return;}
  T.retry=false;practiceCard(T);render();
}
function practiceCard(T,wait){
  const o=OPI[T.cur.op],L=o.lineById[T.cur.line],P=OPP(o.id),c=P.cards[keyAt(L,Math.min(T.ply,L.sans.length-1))];
  const tag=c&&c.w>c.c?' <span class="ot-tag r">tricky</span>':'';
  setCard(`${ic('timer')} Practice · ${h(o.name)} <small>· ${h(L.name)} · line ${T.qi+1} of ${T.queue.length}</small>`,
    `${progressDots(T,L)}${fbHTML(T)}${wait?'<div class="tut-txt">…</div>':`<div class="tut-txt">${T.oppAt!=null?`${sideWord(T.oppAt%2?'b':'w')} played <b>${h(S.hist[T.oppAt].san)}</b>. `:''}Your move.${tag}</div>`}${ctrl([{a:'hint',t:HINT_ICO+' Show the move'},{a:'lib',o:o.id,t:'☰ Library'}])}`);
}
function practiceMove(T,m){
  const o=OPI[T.cur.op],L=o.lineById[T.cur.line],i=T.ply,lm=S.legal,exp=L.sans[i],key=keyAt(L,i);
  if(NORM(san(m,lm))===NORM(exp)){
    if(!T.retry){grade(o.id,key,true);T.ok++;sfx('good');}
    doMove(m,san(m,lm),{});S.opening=null;T.fb=`${ic('check')} <b>${h(exp)}</b>. ${h(L.notes[i].t||'')}`;T.fbm='good';T.hl=hl(L.notes[i]);T.oppAt=null;T.ply++;S.legal=legal(false);saveP();
    practiceStep(T);return;
  }
  const W=whyWrong(o,pathOf(L.sans,i),m,lm,exp);sfx('wrong');
  if(!W.alt&&!T.retry){grade(o.id,key,false);T.bad++;T.miss[i]=true;T.retry=true;saveP();
    if(!T.req[L.id]){T.req[L.id]=1;T.queue.push({op:o.id,line:L.id,start:Math.max(0,i-2)});}}
  T.fb=`${ic('x')} ${W.text}${W.alt?'':` The move is <b>${h(exp)}</b> ${coL(L,i)}: ${h(L.notes[i].t||'')} Play it to go on.`}`;T.fbm='bad';
  T.hl=W.alt?null:hl(L.notes[i],moveArrow(L,i));showWrong(T,m,lm,L.sans.slice(0,i));practiceCard(T);S.busy=true;render();
}
function practiceLineDone(T){
  T.qi++;T.hl=null;
  if(T.qi<T.queue.length){S.busy=true;T.fb=`${ic('check')} Line done.`;T.fbm='good';practiceCard(T,true);render();setTimeout(()=>{if(live(T))practiceLine(T);},900);return;}
  T.done=true;S.busy=true;sfx('solved');
  let next=Infinity;OPS.forEach(o=>{const P=OPP(o.id);for(const k in P.cards){const c=P.cards[k];if(c.d>Date.now())next=Math.min(next,c.d);}});
  const tot=T.ok+T.bad,left=allDue();
  setCard(`${ic('check')} Review finished`,`<div class="ot-stats"><div><b>${tot}</b><small>moves reviewed</small></div><div><b>${pct(T.ok,tot)}%</b><small>right first time</small></div><div><b>${left||'0'}</b><small>still due</small></div></div>
    <div class="tut-txt">${left?'Some moves are due again already: missed moves come back after a minute.':next<Infinity?`Your next review is due <b>${ago(next)}</b>.`:''}</div>
    ${ctrl([left?{a:'prac',o:T.scope||'all',t:'Keep practising →',go:1}:{a:'weak',o:T.scope||'all',t:'Practise my weakest moves',go:1},{a:'lib',t:'☰ Library'}])}`);
  render();
}

/* ================= DRILL and TIME: play the continuation from opening positions ================= */
function scopeOps(scope){
  if(scope&&OPI[scope])return[OPI[scope]];
  if(scope==='mine'){const m=OPS.filter(o=>{const P=OPP(o.id);return o.lines.some(L=>P.learned[L.id]||P.seen[L.id]);});if(m.length)return m;}
  return OPS;
}
function scopeName(scope){return OPI[scope]?OPI[scope].name:scope==='mine'?'my openings':'all openings';}
function startRun(mode,scope){
  prep();prog(true);const T={kind:'ot',mode,scope:scope||'mine',streak:0,lines:0,mv:0,ok:0,done:false,side:'w',left:60000,gain:null};
  if(mode==='time'){T.tick=setInterval(()=>timeTick(T),100);}
  sfx('start');runLine(T);
}
function runLine(T){
  const ops=scopeOps(T.scope),o=rnd(ops),L=rnd(o.lines);
  // Drill starts from a random position early in the line; Time plays lines from the first move
  let start=0;if(T.mode==='drill'){const ps=myPlies(L).filter(i=>i<=Math.min(L.sans.length-3,9));start=ps.length?rnd(ps):0;}
  boardFor(o.side);T.side=o.side;S.tut=T;T.op=o.id;T.line=L.id;T.fb=T.fb||'';T.hl=null;T.lineMiss=false;
  setTo(L.sans.slice(0,start));T.lastT=performance.now();runStep(T);
}
function runStep(T){
  if(T.done||!live(T))return;
  const o=OPI[T.op],path=curPath(),node=o.tree[path];
  if(!node||!Object.keys(node).length)return runLineDone(T);
  if(G.w!==(o.side==='w')){ // opponent: any repertoire reply, so you see every variation
    const ks=Object.keys(node),w=ks.map(k=>node[k].lines.length);let r=Math.random()*w.reduce((a,b)=>a+b,0),k=ks[0];
    for(let j=0;j<ks.length;j++){r-=w[j];if(r<=0){k=ks[j];break;}}
    T.line=rnd(node[k].lines);runCard(T,true);
    oppPlay(T,node[k].san,()=>{T.lastT=performance.now();runStep(T);},T.mode==='time'?120:300,T.mode==='time'?260:400);return;
  }
  runCard(T);render();
}
function runCard(T,wait){
  const o=OPI[T.op],L=o.lineById[T.line],best=T.mode==='drill'?(prog().drill[T.scope]||{}).best||0:(prog().time[T.scope]||{}).best||0;
  const stats=T.mode==='drill'?`<div class="ot-stats"><div><b>${T.streak}</b><small>${ic('flame')} streak</small></div><div><b>${pct(T.ok,T.mv)}%</b><small>accuracy</small></div><div><b>${best}</b><small>best streak</small></div></div>`
    :`<div class="ot-stats"><div class="ot-clock${T.left<10000?' low':''}"><b id="otClock">${Math.ceil(T.left/1000)}</b><small>seconds</small></div><div><b>${T.lines}</b><small>lines</small></div><div><b>${pct(T.ok,T.mv)}%</b><small>accuracy</small></div></div>${T.gain?`<div class="ot-gain ${T.gain>0?'up':'dn'}">${T.gain>0?'+':''}${T.gain} s</div>`:''}`;
  setCard(`${T.mode==='drill'?ic('target')+' Drill':ic('timer')+' Time'} · ${h(scopeName(T.scope))} <small>· ${h(o.name)}</small>`,
    `${stats}${fbHTML(T)}<div class="tut-txt">${wait||S.busy?'…':`${S.hist.length?`After <b>${h(movesText(S.hist.slice(-2),Math.max(0,S.hist.length-2)))}</b>, `:''}play the ${h(o.name)} move. ${sideWord(o.side)} to play.`}</div>${ctrl([{a:'stop',t:'End run'}])}`);
}
function movesText(hs,start){return hs.map((x,k)=>{const p=start+k;return(p%2===0?(p/2+1)+'.':k===0?Math.floor(p/2)+1+'…':'')+x.san;}).join(' ');}
function runMove(T,m){
  const o=OPI[T.op],path=curPath(),node=o.tree[path]||{},lm=S.legal,sn=san(m,lm),n=NORM(sn);
  T.mv++;T.gain=null;
  if(node[n]){ // any move of the repertoire counts; follow the line it belongs to
    T.ok++;if(!node[n].lines.includes(T.line))T.line=rnd(node[n].lines);
    grade(o.id,path+'>'+n,true);doMove(m,sn,{});S.opening=null;S.legal=legal(false);T.fb='';
    if(T.mode==='time'){T.left+=0;}
    runStep(T);return;
  }
  sfx('wrong');const exp=Object.values(node).map(x=>x.san),W=whyWrong(o,path,m,lm,exp[0]);
  grade(o.id,path+'>'+NORM(exp[0]),false);saveP();
  const L=o.lineById[node[NORM(exp[0])].lines[0]],i=S.hist.length;
  T.hl={sq:[],ar:exp.map(s=>{const x=o.lineById[node[NORM(s)].lines[0]].mv[i];return{from:x.from,to:x.to,col:'#4fbf5a'};})};
  T.fb=`${ic('x')} ${W.text} The book move is ${exp.map(s=>`<b>${h(s)}</b> ${coSan(s,lm)}`).join(' or ')}.`;T.fbm='bad';
  if(T.mode==='drill'){T.done=true;showWrong(T,m,lm,curSans());setTimeout(()=>{if(live(T))runOver(T);},1200);runCard(T);render();return;}
  T.left-=5000;T.gain=-5;if(T.left<=0){T.left=0;}
  showWrong(T,m,lm,curSans());runCard(T);render();
  setTimeout(()=>{if(!live(T)||T.done)return;if(T.left<=0)return runOver(T);T.fb=T.fb.replace(/^/,'');runLine(T);},1500);
}
function runLineDone(T){
  T.lines++;sfx('good');
  if(T.mode==='drill'){T.streak++;T.fb=`${ic('check')} Line complete! Streak ${T.streak}.`;}
  else{T.left+=8000;T.gain=8;T.fb=`${ic('check')} Line complete: +8 seconds.`;}
  T.fbm='good';T.hl=null;S.busy=true;runCard(T,true);render();
  setTimeout(()=>{if(live(T)&&!T.done)runLine(T);},T.mode==='time'?450:800);
}
function timeTick(T){
  if(!live(T)||T.done){clearInterval(T.tick);return;}
  const now=performance.now(),dt=now-(T.lastT||now);T.lastT=now;
  if(S.busy||!humanTurn()||el('home').classList.contains('on')||document.hidden)return; // the clock only runs while it's your move
  T.left-=dt;const c=el('otClock');if(c){c.textContent=Math.max(0,Math.ceil(T.left/1000));c.parentNode.classList.toggle('low',T.left<10000);}
  const st=el('statusTxt');if(st)st.textContent=`${Math.max(0,Math.ceil(T.left/1000))} s left`;
  if(T.left<=0){T.left=0;runOver(T);}
}
function runOver(T){
  if(T.over)return;T.over=true;T.done=true;S.busy=true;clearInterval(T.tick);T.hl=T.mode==='drill'?T.hl:null;
  const p=prog(),key=T.scope,R=(T.mode==='drill'?p.drill:p.time)[key]||{best:0,runs:0,bestAcc:0};
  const score=T.mode==='drill'?T.streak:T.lines,acc=pct(T.ok,T.mv),isBest=score>R.best;
  R.runs=(R.runs||0)+1;if(isBest)R.best=score;if(T.mv>=4)R.bestAcc=Math.max(R.bestAcc||0,acc);R.last=score;R.mv=(R.mv||0)+T.mv;R.ok=(R.ok||0)+T.ok;
  (T.mode==='drill'?p.drill:p.time)[key]=R;saveP();sfx(isBest&&score?'solved':'ui');
  const unit=T.mode==='drill'?'line streak':'lines';
  setCard(`${isBest&&score?ic('trophy')+' New personal best!':T.mode==='drill'?ic('target')+' Streak over':ic('timer')+' Time\'s up'}`,
    `${T.mode==='drill'?fbHTML(T):''}<div class="ot-stats"><div><b>${score}</b><small>${unit}</small></div><div><b>${acc}%</b><small>accuracy (${T.ok}/${T.mv})</small></div><div><b>${R.best}</b><small>best ${unit}</small></div></div>
    <div class="tut-txt">${isBest&&score?'That beats your previous best. ':''}${T.mode==='drill'?'Every move you got right also counts toward your Practice reviews.':'Each finished line adds 8 seconds; each wrong move costs 5.'}</div>
    ${ctrl([{a:T.mode,o:T.scope,t:'↺ Try again',go:1},{a:'lib',t:'☰ Library'}])}`);
  render();
}

/* ================= PUZZLES: tactics that come straight out of the opening lines ================= */
function startPuzzle(id){
  prep();prog(true);const P=PZI[id];if(!P||!P.ok)return;const o=OPI[P.op];
  boardFor(P.side);const T={kind:'ot',mode:'puz',pid:id,op:P.op,side:P.side,ply:0,fails:0,hints:0,fb:'',done:false};S.tut=T;
  setTo(P.preArr);T.hl=null;S.human=P.side;sfx('start');puzCard(T);render();
}
function puzCard(T){
  const P=PZI[T.pid],o=OPI[P.op],L=P.line&&o.lineById[P.line],last=S.hist.length&&T.ply===0?S.hist[S.hist.length-1]:null;
  const ctx=T.ply===0&&!T.done?`<div class="ot-opp">${L?`From the <b>${h(o.name)}: ${h(L.name)}</b>. `:`From the <b>${h(o.name)}</b>. `}${h(P.setup||'')}${last?` The last move was <b>${h(last.san)}</b>.`:''}</div>`:'';
  const btn=T.done?[PZ.some(x=>x.ok&&x.id!==P.id&&x.op===P.op&&!(OPP(x.op).puz[x.id]||{}).s)||PZ.length>1?{a:'pznext',t:'Next puzzle →',go:1}:null,L?{a:'learn',o:o.id,l:L.id,t:'Study this line'}:null,{a:'pzlist',t:'☰ Puzzles'}]
    :[{a:'hint',t:HINT_ICO+' Hint'},{a:'pzlist',t:'☰ Puzzles'}];
  setCard(`${ic('puzzle')} ${THEMES[P.theme]||'Tactic'} <small>· ${h(o.name)}</small>`,
    `${ctx}${fbHTML(T)}<div class="tut-txt">${T.done?h(P.why):T.ply===0?`<b>${h(P.title)}</b> Find the strongest move for ${sideWord(P.side)}.`:'Good! Keep going: find the follow-up.'}</div>${ctrl(btn)}`);
}
function puzMove2(T,m){
  const P=PZI[T.pid],lm=S.legal,sn=san(m,lm),exp=P.solSans[T.ply],last=T.ply+1>=P.solSans.length;
  let ok=NORM(sn)===NORM(exp)||(T.ply===0&&(P.alt||[]).map(NORM).includes(NORM(sn)));
  if(!ok&&last){make(m);const mate=inCheck(G.w)&&!legal(false).length;unmake(m);if(mate)ok=true;}
  if(ok){
    doMove(m,sn,{});S.opening=null;S.legal=legal(false);T.hl=null;
    if(last)return puzSolved(T);
    sfx('good');T.fb=`${ic('check')} <b>${h(sn)}</b>! ${h((P.steps||[])[T.ply/2]||'')}`;T.fbm='good';puzCard(T);
    oppPlay(T,P.solSans[T.ply+1],()=>{T.ply+=2;puzCard(T);render();},500);return;
  }
  T.fails++;sfx('wrong');
  const w=P.wrong&&(P.wrong[NORM(sn)]||P.wrong[sn]);
  const W=w?{text:w}:whyWrong(null,'',m,lm,exp);
  T.fb=`${ic('x')} ${W.text}${T.fails>=2?' <i>(Stuck? Press Hint.)</i>':''}`;T.fbm='bad';
  showWrong(T,m,lm,P.preArr.concat(P.solSans.slice(0,T.ply)));puzCard(T);S.busy=true;render();
}
function puzSolved(T){
  const P=PZI[T.pid],R=OPP(P.op).puz,r=R[P.id]||{};T.done=true;S.busy=true;
  r.s=r.s||Date.now();r.f=(r.f||0)+T.fails;r.n=(r.n||0)+1;if(!T.fails&&!T.hints)r.clean=1;R[P.id]=r;saveP();sfx('solved');
  T.fb=`${ic('star')} Solved${T.fails||T.hints?'':' first try'}!`;T.fbm='good';puzCard(T);render();
}
function nextPuzzle(cur){
  prep();const ok=PZ.filter(x=>x.ok),i=ok.findIndex(x=>x.id===cur),P=PZI[cur];
  const unsolved=ok.filter(x=>!(OPP(x.op).puz[x.id]||{}).s&&x.id!==cur);
  const same=unsolved.find(x=>P&&x.op===P.op);
  const nx=same||unsolved[0]||ok[(i+1)%ok.length];if(nx)startPuzzle(nx.id);
}

/* ================= ARENA: a real game that starts with your opening ================= */
function startArena(opId,lvl){
  prep();prog(true);const o=OPI[opId]||OPS[0],LV=LEVELS.find(x=>x.id===lvl)||LEVELS[1];
  if(!signedIn()){sfx('ui');needSignIn();return;}
  prog().arenaLast={op:o.id,lvl:LV.id};saveP();
  boardFor(o.side);const T={kind:'ot',mode:'arena',op:o.id,lvl:LV.id,side:o.side,inBook:true,bookAsk:0,bookOk:0,dev:null,oppDev:null,bookEnd:null,tb:0,done:false,fb:''};
  S.tut=T;setTo([]);sfx('start');T.hl=null;
  arenaCard(T);render();if(o.side==='b')arenaOpp(T);
}
const bookLine=(o,path)=>{const L=linesThrough(o,path);return L.length?L[0]:null;};
function arenaCard(T,extra){
  const o=OPI[T.op],LV=LEVELS.find(x=>x.id===T.lvl);
  const book=T.dev?`${ic('alert')} You left the book at move ${Math.floor(T.dev.ply/2)+1}. We'll look at it after the game.`
    :T.oppDev?`${ic('swords')} Your opponent left the book with <b>${h(T.oppDev.san)}</b>. You're on your own now.`
    :T.bookEnd!=null?`${ic('check')} You played the whole line from memory. Now win the game!`
    :`${ic('cap')} In the book: ${T.bookOk}/${T.bookAsk} moves right so far.`;
  setCard(`${ic('swords')} Arena · ${h(o.name)} <small>· vs ${LV.name} (${LV.elo})</small>`,
    `${fbHTML(T)}<div class="ot-opp">${book}</div>${extra||''}${ctrl([{a:'resign',t:'Resign'},{a:'lib',o:o.id,t:'☰ Library'}])}`);
}
function arenaMove(T,m){
  const o=OPI[T.op],lm=S.legal,sn=san(m,lm),n=NORM(sn),path=curPath();T.fb='';
  if(T.inBook){const node=o.tree[path];
    if(node&&Object.keys(node).length){T.bookAsk++;
      if(node[n]){T.bookOk++;grade(o.id,path+'>'+n,true);}
      else{const exp=Object.values(node).map(x=>x.san),L=o.lineById[node[NORM(exp[0])].lines[0]];
        grade(o.id,path+'>'+NORM(exp[0]),false);
        T.dev={ply:S.hist.length,san:sn,exp,line:L.id,note:L.notes[S.hist.length].t||'',why:whyWrong(o,path,m,lm,exp[0]).text};T.inBook=false;
        T.fb=`${ic('alert')} Not the book move: the ${h(o.name)} plays <b>${exp.map(h).join('</b> or <b>')}</b> here. Keep playing; we'll go over it after the game.`;T.fbm='bad';sfx('wrong');}
      saveP();
    }else{T.inBook=false;if(!T.oppDev&&!T.dev)T.bookEnd=S.hist.length;}
  }
  doMove(m,sn,{});S.opening=null;S.legal=legal(false);
  if(T.inBook&&!(o.tree[curPath()]&&Object.keys(o.tree[curPath()]).length)){T.inBook=false;T.bookEnd=S.hist.length;}
  if(arenaOver(T))return;
  arenaCard(T);render();arenaOpp(T);
}
function arenaOpp(T){
  const o=OPI[T.op],LV=LEVELS.find(x=>x.id===T.lvl),path=curPath(),node=T.inBook?o.tree[path]:null;
  let mv=null;
  if(node&&Object.keys(node).length&&(S.hist.length<6||Math.random()<LV.follow)){const ks=Object.keys(node);mv=node[rnd(ks)].san;}
  S.busy=true;render();
  setTimeout(()=>{if(!live(T))return;
    let m=null;const lm=legal(false);
    if(mv)m=findSan(mv,lm);
    if(!m){const B=Object.assign({},strengthFor(LV.elo),{book:0});m=botSearch(B).move;
      if(T.inBook&&node&&Object.keys(node).length){T.oppDev={ply:S.hist.length,san:san(m,lm)};T.inBook=false;}}
    if(!m){arenaOver(T,true);return;}
    animateMove(m,430,()=>{if(!live(T))return;doMove(m,san(m,lm),{});S.opening=null;S.busy=false;S.legal=legal(false);
      if(T.inBook&&!(o.tree[curPath()]&&Object.keys(o.tree[curPath()]).length)){T.inBook=false;if(T.bookEnd==null&&!T.dev&&!T.oppDev)T.bookEnd=S.hist.length;}
      if(arenaOver(T))return;arenaCard(T);render();});
  },mv?450:250);
}
function arenaOver(T,force,resign){
  let res=null;const ms=legal(false);
  if(resign)res={type:'resign',winner:T.side==='w'?'b':'w'};
  else if(!ms.length)res=inCheck(G.w)?{type:'mate',winner:G.w?'b':'w'}:{type:'stalemate'};
  else if(G.hm>=100)res={type:'fifty'};
  else if(S.keys.filter(k=>k===S.keys[S.keys.length-1]).length>=3)res={type:'rep'};
  else if(insufficient())res={type:'material'};
  if(!res)return false;
  T.done=true;T.res=res;S.busy=true;
  const p=prog(),A=p.arena;A.g++;if(!res.winner)A.d++;else if(res.winner===T.side)A.w++;else A.l++;A.bk+=T.bookAsk;A.bkOk+=T.bookOk;saveP();
  sfx(res.winner===T.side?'solved':res.winner?'wrong':'ui');
  T.mv=encMoves();arenaReport(T,null);render();
  setTimeout(()=>arenaAnalyse(T),60);
  return true;
}
function resultText(T){const r=T.res,me=r.winner===T.side;
  return r.type==='resign'?'You resigned':r.type==='mate'?(me?'Checkmate: you win!':'Checkmate: you lost'):r.type==='stalemate'?'Stalemate: a draw':r.type==='fifty'?'Draw by the 50-move rule':r.type==='rep'?'Draw by repetition':'Draw: not enough pieces to mate';}
function arenaReport(T,an){
  const o=OPI[T.op],mvn=p=>`${Math.floor(p/2)+1}${p%2?'…':'.'}`;
  let open='';
  if(T.dev)open=`<div class="ot-rep bad"><b>Opening:</b> you left the book on move ${Math.floor(T.dev.ply/2)+1} with <b>${h(T.dev.san)}</b>. The ${h(o.name)} plays <b>${T.dev.exp.map(h).join('</b> or <b>')}</b>: ${h(T.dev.note)} ${T.dev.why&&!/leads away from/.test(T.dev.why)?'<br>'+T.dev.why:''}
      ${ctrl([{a:'learn',o:o.id,l:T.dev.line,t:'Study that line'}])}</div>`;
  else if(T.oppDev)open=`<div class="ot-rep good"><b>Opening:</b> you knew every book move until your opponent left the book on move ${Math.floor(T.oppDev.ply/2)+1} with <b>${h(T.oppDev.san)}</b>.</div>`;
  else open=`<div class="ot-rep good"><b>Opening:</b> you played all ${T.bookOk} book moves from memory.</div>`;
  let mist='';
  if(!an)mist=`<div class="tut-txt"><span class="ell">Looking for your mistakes…</span></div>`;
  else if(!an.length)mist=`<div class="ot-rep good"><b>After the opening:</b> no big mistakes found. Nicely played.</div>`;
  else mist=`<div class="ot-rep"><b>Mistakes after the opening:</b><ul>${an.map(x=>`<li><b>${mvn(x.ply)} ${h(x.san)}</b>${x.loss>=300?' (a blunder)':''}: better was <b>${h(x.best)}</b>. ${h(x.why)}</li>`).join('')}</ul></div>`;
  setCard(`${T.res.winner===T.side?ic('trophy'):ic('swords')} ${resultText(T)}`,`${open}${mist}${ctrl([{a:'review',t:ic('chart')+' Full engine review'},{a:'arena',o:o.id,l:T.lvl,t:'↺ Play again',go:1},{a:'lib',o:o.id,t:'☰ Library'}])}`);
}
function arenaAnalyse(T){ // check each of your moves after the book with a short search; keep the three worst
  const hist=S.hist.slice(),from=T.dev?T.dev.ply+1:T.oppDev?T.oppDev.ply:T.bookEnd||0,out=[];let k=0;
  const myW=T.side==='w';
  const step=()=>{
    if(!live(T))return;
    const t0=performance.now();
    withTemp(()=>{
      resetPos();for(let j=0;j<k;j++)make(hist[j].m);
      while(k<hist.length&&performance.now()-t0<40){
        const H=hist[k];
        if(G.w===myW&&k>=from&&k<from+80){
          const best=searchRoot(3,0),played=moveScore(H.m);
          if(best.move&&best.score-played>=120&&best.score<MATE-500){
            let why='';try{why=explainMove(best.move);}catch(e){}
            out.push({ply:k,san:H.san,best:san(best.move,legal(false)),loss:best.score-played,why});}
        }
        make(H.m);k++;
      }
    });
    if(k<hist.length){setTimeout(step,0);return;}
    out.sort((a,b)=>b.loss-a.loss);T.an=out.slice(0,3).sort((a,b)=>a.ply-b.ply);arenaReport(T,T.an);render();
  };
  step();
}

/* ================= EXPLORE: step through a line on the big board ================= */
function startExplore(opId,lineId,ply){
  prep();prog(true);const o=OPI[opId],L=o&&(o.lineById[lineId]||o.lines[0]);if(!L)return;
  boardFor(o.side);const T={kind:'ot',mode:'view',op:o.id,line:L.id,side:o.side,ply:0,fb:''};S.tut=T;
  exploreTo(T,ply==null?0:ply);
}
function exploreTo(T,k){
  const o=OPI[T.op],L=o.lineById[T.line];k=Math.max(0,Math.min(L.sans.length,k));T.ply=k;
  setTo(L.sans.slice(0,k));S.human=G.w?'w':'b';S.flip=o.side==='b';
  const n=k?L.notes[k-1]:null;T.hl=n?hl(n):null;
  const next=k<L.sans.length?L.sans[k]:null;
  setCard(`${ic('eye')} Explore · ${h(o.name)}`,`<div class="ot-chips">${o.lines.map(x=>`<button class="${x.id===L.id?'on':''}" data-ot="exline" data-l="${x.id}">${h(x.name)}</button>`).join('')}</div>
    ${fbHTML(T)}<div class="tut-txt">${k?`<b>${h(movesText([S.hist[k-1]],k-1))}</b> ${h(n.t||'')}`:h(o.sum)}</div>
    <div class="tut-txt ot-dim">${next?`Next: <b>${h(next)}</b> ${coL(L,k)}. Press → or play it on the board.`:'End of the line.'}</div>
    ${ctrl([{a:'exfirst',t:'|◀'},{a:'exprev',t:'◀'},{a:'exnext',t:'▶',go:1},{a:'learn',o:o.id,l:L.id,t:'Learn this line'},{a:'lib',o:o.id,t:'☰ Library'}])}`);
  T.fb='';render();
}
function exploreMove(T,m){
  const o=OPI[T.op],path=curPath(),node=o.tree[path]||{},lm=S.legal,n=NORM(san(m,lm));
  if(node[n]){const L=o.lineById[T.line];if(!(L.sans[T.ply]&&NORM(L.sans[T.ply])===n))T.line=node[n].lines[0];exploreTo(T,T.ply+1);return;}
  const W=whyWrong(o,path,m,lm,Object.values(node)[0]&&Object.values(node)[0].san);
  T.fb=`${ic('x')} ${W.text}`;T.fbm='bad';exploreTo(T,T.ply);
}

/* ================= hooks called from the main page ================= */
const OT={
  move(m){const T=S.tut;if(!T||S.busy||T.done)return;
    if(T.mode==='learn')learnMove(T,m);else if(T.mode==='practice')practiceMove(T,m);else if(T.mode==='drill'||T.mode==='time')runMove(T,m);
    else if(T.mode==='puz')puzMove2(T,m);else if(T.mode==='arena')arenaMove(T,m);else if(T.mode==='view')exploreMove(T,m);},
  undo(){const T=S.tut;if(!T)return;
    if(T.mode==='learn')startLearn(T.op,T.line,T.phase,T.acad);
    else if(T.mode==='view')exploreTo(T,T.ply-1);
    else if(T.mode==='arena'&&!T.done&&!S.busy&&S.hist.length>=2){const n=humanTurn()?2:1;setTo(curSans().slice(0,-n));S.human=T.side;T.tb++;T.fb=`${ic('undo')||''} Move taken back.`;T.fbm='';arenaCard(T);render();}
    else if(T.mode==='puz'&&!T.done&&!S.busy){T.ply=0;setTo(PZI[T.pid].preArr);S.human=T.side;T.fb='';puzCard(T);render();}},
  hint(){const T=S.tut;if(!T||S.busy||T.done||!humanTurn())return;let L,i,ar=null;
    if(T.mode==='learn'||T.mode==='practice'){const o=OPI[T.op||T.cur.op];L=o.lineById[T.line||T.cur.line];i=T.ply;ar=moveArrow(L,i);
      if(!T.miss[i]){T.miss[i]=true;if(T.mode==='practice'&&!T.retry){grade(o.id,keyAt(L,i),false);T.bad++;T.retry=true;saveP();}}
      T.fb=`${HINT_ICO} The move is <b>${h(L.sans[i])}</b> ${coL(L,i)}. ${h(L.notes[i].t||'')}`;T.fbm='tip';T.hl=hl(L.notes[i],ar);
      T.mode==='learn'?learnCard(T):practiceCard(T);T.hl=hl(L.notes[i],ar);}
    else if(T.mode==='puz'){const P=PZI[T.pid],lm=S.legal,m=findSan(P.solSans[T.ply],lm);T.hints++;if(!m)return;
      if(!T.hintStage){T.hintStage=1;T.hl={sq:[{i:m.from,c:'g'}],ar:[]};T.fb=`${HINT_ICO} Look at your <b>${pieceName(m.p)}</b> on <b>${SQN(m.from)}</b>. Press Hint again to see the move.`;}
      else{T.hl=null;T.fb=`${HINT_ICO} Play <b>${h(P.solSans[T.ply])}</b> ${coTxt(m.from,m.to)}.`;}
      T.fbm='tip';puzCard(T);}
    else if(T.mode==='arena'){const o=OPI[T.op],node=T.inBook&&o.tree[curPath()];
      if(node&&Object.keys(node).length){const s=Object.values(node)[0].san;T.fb=`${HINT_ICO} The book move is <b>${h(s)}</b> ${coSan(s,S.legal)}. (This one counts as a miss.)`;T.fbm='tip';
        if(!T.hintAt||T.hintAt!==S.hist.length){T.hintAt=S.hist.length;grade(o.id,curPath()+'>'+NORM(s),false);saveP();}
        T.hl=null;}
      else T.fb=`${HINT_ICO} No hints once the opening is over. It's a real game now!`;T.fbm='tip';arenaCard(T);}
    else if(T.mode==='view'){const o=OPI[T.op],L=o.lineById[T.line];if(T.ply<L.sans.length){T.fb=`${HINT_ICO} Next is <b>${h(L.sans[T.ply])}</b> ${coL(L,T.ply)}.`;T.fbm='tip';exploreTo(T,T.ply);return;}}
    else{T.fb=`${HINT_ICO} No hints in ${MODE_NAME[T.mode]} mode. Learn and Practice have them.`;T.fbm='tip';runCard(T);}
    sfx('hint');render();},
  side(){const T=S.tut;return MODE_NAME[T.mode]||'Openings';},
  open(){const T=S.tut,o=OPI[T.op||(T.cur&&T.cur.op)];if(!o)return'Opening trainer';const L=o.lineById[T.line||(T.cur&&T.cur.line)];
    return`${ic('cap')} ${h(o.name)}${L&&T.mode!=='drill'&&T.mode!=='time'?`: <b>${h(L.name)}</b>`:''}`;},
  status(){const T=S.tut;if(T.mode==='time'&&!T.done)return`${Math.max(0,Math.ceil(T.left/1000))} s left`;
    if(T.done)return T.mode==='arena'&&T.res?resultText(T):T.mode==='puz'?'✓ Solved!':T.mode==='drill'?'Run over':T.mode==='time'?'Time\'s up':'✓ Done';
    if(S.busy)return T.mode==='arena'?'Opponent is thinking…':'Opponent is replying…';
    return humanTurn()?(T.mode==='view'?`${sideWord(G.w?'w':'b')} to move`:`Your move (${sideWord(S.human)})`):'…';},
  overlay(board){const T=S.tut;if(!T||!T.hl||S.view!=null)return;
    for(const q of T.hl.sq||[]){const d=board.children[S.flip?63-q.i:q.i];if(d)d.insertAdjacentHTML('beforeend',`<div class="ot-sq ${q.c}"></div>`);}
  },
  dueCount:()=>{try{return allDue();}catch(e){return 0;}},
};
window.OT=OT;

/* ================= the library (home screen pages) ================= */
const OTV={page:'hub',id:null,line:null,ply:null,msg:null,scope:'mine',aop:null,lvl:'club'};
function openLib(state,msg){Object.assign(OTV,{line:null,ply:null},state||{});OTV.msg=msg||null;openHome('ot');}
function miniBoard(b,flip,mark){let s='';for(let i=0;i<64;i++){const sq=flip?63-i:i,r=sq>>3,c=sq&7,p=b[sq];
  s+=`<i class="${(r+c)%2?'d':'l'}${mark&&mark.includes(sq)?' m':''}">${p?pieceHTML(p):''}</i>`;}return`<div class="ot-mini">${s}</div>`;}
function bar(a,b,cls){return`<div class="ot-bar ${cls||''}"><i style="width:${pct(a,b)}%"></i></div>`;}
function tile(a,o,icon,name,sub,badge){return`<button class="ot-tile" data-ot="${a}"${o?` data-o="${o}"`:''}>${badge?`<em>${badge}</em>`:''}<span>${ic(icon)}</span><b>${name}</b><small>${sub}</small></button>`;}
function headHTML(title,back){return`<div class="vhead"><button class="back" ${back?`data-ot="${back}"`:'data-a="home"'}>← Back</button><h2>${title}</h2></div>`;}
function hub(v){
  const p=prog(true);let L=0,N=0;OPS.forEach(o=>o.lines.forEach(x=>{N++;if(OPP(o.id).learned[x.id])L++;}));
  const due=allDue(),acc=pct(p.st.c,p.st.c+p.st.w),pz=PZ.filter(x=>x.ok),solved=pz.filter(x=>(OPP(x.op).puz[x.id]||{}).s).length;
  const db=Object.values(p.drill).reduce((m,x)=>Math.max(m,x.best||0),0),tb=Object.values(p.time).reduce((m,x)=>Math.max(m,x.best||0),0);
  const card=o=>{const s=opStat(o);return`<button class="ot-op" data-ot="op" data-o="${o.id}">${miniBoard(o.lines[0].boards[Math.min(o.lines[0].sans.length,o.side==='w'?5:4)],o.side==='b')}
    <span class="ot-opi"><b>${h(o.name)}</b><small>${o.eco} · ${s.learned}/${s.lines} lines learned${s.due?` · <span class="due">${s.due} due</span>`:''}</small>${bar(s.known,s.moves)}</span></button>`;};
  v.innerHTML=`${headHTML('Opening trainer')}
  ${OTV.msg?`<div class="ot-msg">${h(OTV.msg)}</div>`:''}
  <div class="ot-sum"><div><b>${L}<i>/</i>${N}</b><small>lines learned</small></div><div><b>${due}</b><small>moves due</small></div><div><b>${p.st.c+p.st.w?acc+'%':'–'}</b><small>accuracy</small></div><div><b>${solved}<i>/</i>${pz.length}</b><small>puzzles</small></div></div>
  <div class="ot-tiles">
    ${tile('learnpick','','cap','Learn','Pick an opening below')}
    ${tile('prac','all','timer','Practice',due?`${due} move${due>1?'s':''} to review`:L?'All caught up':'Learn a line first',due||'')}
    ${tile('drillpick','','target','Drill',db?`Best streak ${db}`:'Keep a streak going')}
    ${tile('timepick','','bolt','Time',tb?`Best ${tb} lines in 60 s`:'Beat the clock')}
    ${tile('pzlist','','puzzle','Puzzles',`${solved}/${pz.length} solved`)}
    ${tile('arenapick','','swords','Arena',p.arena.g?`${p.arena.w} won of ${p.arena.g}`:'Use it in a real game')}
  </div>
  <h4 class="mhead">Openings for White</h4><div class="ot-ops">${OPS.filter(o=>o.side==='w').map(card).join('')}</div>
  <h4 class="mhead">Openings for Black</h4><div class="ot-ops">${OPS.filter(o=>o.side==='b').map(card).join('')}</div>
  <p class="ot-foot">Learn a line with notes, then play it from memory. Learned lines come back in Practice on a schedule: soon after a mistake, further apart each time you get them right. Drill, Time and Arena count toward the same reviews.</p>`;
}
function opPage(v){
  const o=OPI[OTV.id];if(!o){OTV.page='hub';return hub(v);}
  const P=OPP(o.id),L=o.lineById[OTV.line]||o.lines[0],k=OTV.ply==null?L.sans.length:OTV.ply,s=opStat(o);
  const mark=k?[L.mv[k-1].from,L.mv[k-1].to]:[];const n=k?L.notes[k-1]:null;
  const st=x=>{const t=lineStat(x);return t.learned?(t.due?`<span class="ot-tag r">${t.due} due</span>`:t.known===t.n?'<span class="ot-tag g">mastered</span>':'<span class="ot-tag g">learned</span>'):t.seen?'<span class="ot-tag">seen</span>':'<span class="ot-tag">new</span>';};
  const pz=PZ.filter(x=>x.ok&&x.op===o.id);
  v.innerHTML=`${headHTML(h(o.name),'hub')}
  ${OTV.msg?`<div class="ot-msg">${h(OTV.msg)}</div>`:''}
  <p class="ot-lead"><span class="ot-tag">${o.side==='w'?'For White':'For Black'}</span> <span class="ot-tag">${o.eco}</span> ${h(o.sum)}</p>
  <div class="ot-sum"><div><b>${s.learned}<i>/</i>${s.lines}</b><small>lines learned</small></div><div><b>${s.known}<i>/</i>${s.moves}</b><small>moves mastered</small></div><div><b>${s.due}</b><small>due now</small></div><div><b>${s.solved}<i>/</i>${s.pz}</b><small>puzzles</small></div></div>
  <div class="ot-study">
    <div class="ot-bwrap">${miniBoard(L.boards[k],o.side==='b',mark)}
      <div class="ot-nav"><button data-ot="ply" data-l="${L.id}" data-k="0">|◀</button><button data-ot="ply" data-l="${L.id}" data-k="${Math.max(0,k-1)}">◀</button><button data-ot="ply" data-l="${L.id}" data-k="${Math.min(L.sans.length,k+1)}">▶</button><button data-ot="ply" data-l="${L.id}" data-k="${L.sans.length}">▶|</button></div>
      <div class="ot-note">${k?`<b>${h(movesText([{san:L.sans[k-1]}],k-1))}</b> ${h(n.t||'')}`:h(L.info||'')}</div></div>
    <div class="ot-moves">${L.sans.map((x,i)=>`<button class="${i===k-1?'on':''}${myPly(o,i)?' me':''}" data-ot="ply" data-l="${L.id}" data-k="${i+1}"><b>${i%2===0?(i/2+1)+'.':''}${h(x)}</b><small>${h(L.notes[i].t||'')}</small></button>`).join('')}</div>
  </div>
  <div class="ot-row">
    <button class="ot-btn go" data-ot="learn" data-o="${o.id}" data-l="${L.id}">${ic('cap')} Learn this line</button>
    <button class="ot-btn" data-ot="recall" data-o="${o.id}" data-l="${L.id}">${ic('target')} Test from memory</button>
    <button class="ot-btn" data-ot="explore" data-o="${o.id}" data-l="${L.id}" data-k="${k}">${ic('eye')} Explore on the big board</button>
  </div>
  <h4 class="mhead">Lines</h4>
  <div class="ot-lines">${o.lines.map(x=>`<div class="ot-line${x.id===L.id?' on':''}"><button class="ot-ln" data-ot="ply" data-l="${x.id}" data-k="${x.sans.length}"><b>${h(x.name)}${x.main?' <span class="ot-tag">main line</span>':''}</b><small>${h(x.info||'')}</small><small class="ot-dim">${h(movesText(x.sans.map(s=>({san:s})).slice(0,8),0))}${x.sans.length>8?' …':''}</small></button>${st(x)}
    <button class="ot-mini-btn" data-ot="learn" data-o="${o.id}" data-l="${x.id}">${P.learned[x.id]?'Review':'Learn'}</button></div>`).join('')}</div>
  <h4 class="mhead">Train this opening</h4>
  <div class="ot-row">
    <button class="ot-btn" data-ot="prac" data-o="${o.id}">${ic('timer')} Practice${s.due?` (${s.due} due)`:''}</button>
    <button class="ot-btn" data-ot="drill" data-o="${o.id}">${ic('target')} Drill</button>
    <button class="ot-btn" data-ot="time" data-o="${o.id}">${ic('bolt')} Time</button>
    <button class="ot-btn" data-ot="arenapick" data-o="${o.id}">${ic('swords')} Arena</button>
  </div>
  <h4 class="mhead">Key ideas</h4><ul class="ot-list">${o.ideas.map(x=>`<li>${h(x)}</li>`).join('')}</ul>
  <h4 class="mhead">Common mistakes</h4><ul class="ot-list">${(o.mistakes||[]).map(x=>`<li><b>${x.who==='you'?'Don\'t play':'If they play'} ${h(x.bad)}</b> <span class="ot-dim">after ${h(movesText(x.at.split(' ').map(s=>({san:s})).slice(-2),x.at.split(' ').length-2))}</span>: ${h(x.why)}</li>`).join('')}</ul>
  <h4 class="mhead">Tactics from this opening</h4>
  <div class="ot-pzs">${pz.length?pz.map(x=>pzBtn(x)).join(''):'<p class="ot-dim">No puzzles for this opening yet.</p>'}</div>`;
}
function pzBtn(x){const r=OPP(x.op).puz[x.id]||{};return`<button class="ot-pz${r.s?' done':''}" data-ot="pz" data-o="${x.id}">${miniBoard(x.board,x.side==='b')}<b>${h(x.title)}</b><small>${THEMES[x.theme]||''}${r.s?' · solved':''}</small></button>`;}
function pzPage(v){
  v.innerHTML=`${headHTML('Opening puzzles','hub')}<p class="ot-lead">Every puzzle comes from a line in the library: a trap, or a mistake you can punish. Each one explains why the right move works and why the tempting ones fail.</p>
  ${OPS.map(o=>{const ps=PZ.filter(x=>x.ok&&x.op===o.id);return ps.length?`<h4 class="mhead">${h(o.name)}</h4><div class="ot-pzs">${ps.map(pzBtn).join('')}</div>`:'';}).join('')}`;
}
function scopePage(v,mode){
  const p=prog(),R=mode==='drill'?p.drill:p.time,mine=OPS.some(o=>{const P=OPP(o.id);return o.lines.some(L=>P.learned[L.id]||P.seen[L.id]);});
  const sc=(id,name)=>{const r=R[id]||{};return`<button class="ot-sc${OTV.scope===id?' on':''}" data-ot="scope" data-o="${id}"><b>${h(name)}</b><small>${r.best?`Best ${r.best}${mode==='time'?' lines':''}`:'Not played yet'}</small></button>`;};
  v.innerHTML=`${headHTML(mode==='drill'?'Drill':'Time','hub')}
  <p class="ot-lead">${mode==='drill'?'You get a position from an opening. Play the right continuation until the line ends, then the next line comes. One wrong move ends the streak, so go for your best.':'60 seconds on the clock. Play through opening lines as fast as you can: each finished line adds 8 seconds, each wrong move costs 5 and ends that line.'}</p>
  <div class="ot-scs">${mine?sc('mine','My openings'):''}${sc('all','All openings')}${OPS.map(o=>sc(o.id,o.name)).join('')}</div>
  <div class="ot-row"><button class="ot-btn go big" data-ot="${mode}" data-o="${mine||OTV.scope!=='mine'?OTV.scope:'all'}">${ic(mode==='drill'?'target':'bolt')} Start</button></div>`;
}
function arenaPage(v){
  const last=prog().arenaLast||{};const op=OTV.aop||last.op||OPS[0].id,lv=OTV.lvl||last.lvl||'club',A=prog().arena;
  v.innerHTML=`${headHTML('Arena','hub')}
  <p class="ot-lead">A real game against the computer that starts with the opening you pick. Play it from memory: the trainer checks every opening move, notes where you leave the book, and goes over your mistakes after the game.${signedIn()?'':' <b>Sign in to play the computer.</b>'}</p>
  ${A.g?`<div class="ot-sum"><div><b>${A.g}</b><small>games</small></div><div><b>${A.w}·${A.l}·${A.d}</b><small>W · L · D</small></div><div><b>${pct(A.bkOk,A.bk)}%</b><small>book moves right</small></div></div>`:''}
  <h4 class="mhead">Opening</h4><div class="ot-scs">${OPS.map(o=>`<button class="ot-sc${o.id===op?' on':''}" data-ot="aop" data-o="${o.id}"><b>${h(o.name)}</b><small>You play ${o.side==='w'?'White':'Black'}</small></button>`).join('')}</div>
  <h4 class="mhead">Opponent</h4><div class="ot-scs">${LEVELS.map(x=>`<button class="ot-sc${x.id===lv?' on':''}" data-ot="lvl" data-o="${x.id}"><b>${x.name} · ${x.elo}</b><small>${x.txt}</small></button>`).join('')}</div>
  <div class="ot-row"><button class="ot-btn go big${signedIn()?'':' locked'}" data-ot="arena" data-o="${op}" data-l="${lv}">${ic('swords')} Start the game</button></div>`;
}
function renderLib(){
  prep();prog(true);const v=el('homeView');
  if(OTV.page==='op')opPage(v);else if(OTV.page==='puz')pzPage(v);else if(OTV.page==='drill'||OTV.page==='time')scopePage(v,OTV.page);
  else if(OTV.page==='arena')arenaPage(v);else hub(v);
  OTV.msg=null;
}
// the main menu gets an "Opening trainer" button next to the Academy
function addMenuButton(){
  if(HOME.view!=='main')return;const v=el('homeView');if(!v||v.querySelector('[data-ot="hub"]'))return;
  const after=v.querySelector('[data-a="how"]')||v.querySelector('[data-a="learn"]');if(!after)return;
  let due=0;try{due=allDue();}catch(e){}
  after.insertAdjacentHTML('afterend',`<button class="hbtn sm" data-ot="hub"><span class="hic lt">${pieceHTML('b')}</span><span><b>Opening trainer${due?` <em class="ot-badge">${due}</em>`:''}</b><small>${D.openings.length} openings · learn, drill, play</small></span></button>`);
}
// the Academy gets an "Openings" course for each opening: you find every move yourself and are corrected when it's wrong
function startAcad(opId,lineId){
  prep();prog(true);const o=OPI[opId];if(!o)return;let L=lineId&&o.lineById[lineId];
  if(!L){const P=OPP(o.id);L=o.lines.find(x=>!P.learned[x.id])||o.lines.slice().sort((a,b)=>lineStat(b).due-lineStat(a).due||lineStat(b).weak-lineStat(a).weak)[0];}
  startLearn(o.id,L.id,'recall',true);
}
function addAcademyOpenings(){
  if(HOME.view!=='learn')return;const v=el('homeView');if(!v||v.querySelector('.ot-acad'))return;
  const c=v.querySelector('.courses');if(!c)return;prep();prog(true);
  const row=o=>{const s=opStat(o);return`<button class="course" data-ot="acad" data-o="${o.id}"><span class="hic">${pieceHTML(o.side==='w'?'B':'b')}</span><span class="cn"><b>${h(o.name)}</b><small>For ${sideWord(o.side)} · ${s.learned}/${s.lines} lines${s.due?` · ${s.due} to review`:''}</small><span class="bar"><i style="width:${pct(s.learned,s.lines)}%"></i></span></span></button>`;};
  c.insertAdjacentHTML('afterend',`<div class="ot-acad"><h3>Openings</h3><p class="lead small">Find each move yourself. If you play a wrong one, you'll see why it's wrong and which move the opening plays, then you play it.</p><div class="courses">${OPS.map(row).join('')}</div></div>`);
}
const _renderHome=window.renderHome;
window.renderHome=function(){if(HOME.view==='ot'){renderLib();return;}_renderHome.apply(this,arguments);addMenuButton();addAcademyOpenings();};

/* ================= clicks ================= */
document.addEventListener('click',e=>{
  const b=e.target.closest('[data-ot]');if(!b)return;
  const inHome=!!b.closest('#home'),inCard=!!b.closest('#card');if(!inHome&&!inCard)return;
  const a=b.dataset.ot,o=b.dataset.o,l=b.dataset.l,k=b.dataset.k;e.stopPropagation();
  prep();sfx('ui');
  const T=S.tut&&S.tut.kind==='ot'?S.tut:null;
  if(a==='hub')openLib({page:'hub'});
  else if(a==='op')openLib({page:'op',id:o});
  else if(a==='lib'){if(T&&T.tick)clearInterval(T.tick);openLib(o?{page:'op',id:o}:{page:'hub'});}
  else if(a==='ply'){OTV.line=l;OTV.ply=k==null||isNaN(+k)?null:+k;renderLib();}
  else if(a==='learnpick'){const el2=el('homeView').querySelector('.ot-ops');if(el2)el2.scrollIntoView({behavior:'smooth',block:'start'});}
  else if(a==='learn')startLearn(o,l,'guide');
  else if(a==='recall')startLearn(o,l,'recall');
  else if(a==='acad')startAcad(o,l);
  else if(a==='acadback')openHome('learn');
  else if(a==='explore')startExplore(o,l,k!=null?+k:0);
  else if(a==='restart'&&T)startLearn(T.op,T.line,T.phase,T.acad);
  else if(a==='hint')OT.hint();
  else if(a==='prac')startPractice(o||'all',false);
  else if(a==='weak')startPractice(o||'all',true);
  else if(a==='drillpick'){OTV.page='drill';if(!OTV.scope)OTV.scope='mine';renderLib();}
  else if(a==='timepick'){OTV.page='time';if(!OTV.scope)OTV.scope='mine';renderLib();}
  else if(a==='scope'){OTV.scope=o;renderLib();}
  else if(a==='drill'||a==='time'){if(T&&T.tick)clearInterval(T.tick);startRun(a,o||'mine');}
  else if(a==='stop'&&T){T.done=false;runOver(T);}
  else if(a==='pzlist'){if(T&&T.tick)clearInterval(T.tick);openLib({page:'puz'});}
  else if(a==='pz')startPuzzle(o);
  else if(a==='pznext'&&T)nextPuzzle(T.pid);
  else if(a==='arenapick'){OTV.page='arena';if(o)OTV.aop=o;renderLib();if(!inHome)openLib({page:'arena'});}
  else if(a==='aop'){OTV.aop=o;renderLib();}
  else if(a==='lvl'){OTV.lvl=o;renderLib();}
  else if(a==='arena')startArena(o,l);
  else if(a==='resign'&&T&&T.mode==='arena'&&!T.done){if(b.classList.contains('warn')){arenaOver(T,false,true);}else{b.classList.add('warn');b.textContent='Tap again to resign';}}
  else if(a==='review'&&T&&T.mv){reviewRecord({mv:T.mv,side:T.side,winner:T.res&&T.res.winner,type:T.res&&T.res.type},{[T.side]:meName(),[T.side==='w'?'b':'w']:'Opponent'});}
  else if(a==='exline'&&T){T.line=l;exploreTo(T,0);}
  else if(a==='exfirst'&&T)exploreTo(T,0);
  else if(a==='exprev'&&T)exploreTo(T,T.ply-1);
  else if(a==='exnext'&&T)exploreTo(T,T.ply+1);
},true);
document.addEventListener('keydown',e=>{const T=S&&S.tut;if(!T||T.kind!=='ot'||T.mode!=='view'||el('home').classList.contains('on'))return;
  if(e.key==='ArrowRight'){e.preventDefault();e.stopPropagation();exploreTo(T,T.ply+1);}else if(e.key==='ArrowLeft'){e.preventDefault();e.stopPropagation();exploreTo(T,T.ply-1);}},true);

/* ================= styles ================= */
const css=`
.ot-sq{position:absolute;inset:0;pointer-events:none;z-index:2}
.ot-sq.g{box-shadow:inset 0 0 0 4px rgba(90,169,255,.9);background:rgba(90,169,255,.18)}
.ot-sq.r{box-shadow:inset 0 0 0 4px rgba(235,84,70,.9);background:rgba(235,84,70,.2)}
.ot-dots{display:flex;gap:4px;flex-wrap:wrap;margin:2px 0 8px}.ot-dots i{width:10px;height:10px;border-radius:50%;background:var(--line)}
.ot-dots i.ok{background:#5bbf5a}.ot-dots i.no{background:#e0644f}.ot-dots i.cur{background:var(--accent);box-shadow:0 0 0 2px rgba(228,181,78,.35)}
.ot-opp{background:var(--panel2);border-left:3px solid var(--accent);border-radius:6px;padding:7px 10px;margin:6px 0;font-size:14px;line-height:1.45}
.ot-ctrl{flex-wrap:wrap}
.ot-stats{display:flex;gap:8px;margin:4px 0 8px}.ot-stats>div{flex:1;background:var(--panel2);border-radius:8px;padding:6px 8px;text-align:center}
.ot-stats b{display:block;font-size:20px}.ot-stats small{color:var(--muted);font-size:11px}
.ot-clock b{font-size:28px;color:var(--accent);font-variant-numeric:tabular-nums}.ot-clock.low b{color:#ff6b57;animation:otpulse .8s infinite}
@keyframes otpulse{50%{opacity:.55}}
.ot-gain{text-align:center;font-weight:800;margin:-2px 0 6px}.ot-gain.up{color:#5bbf5a}.ot-gain.dn{color:#ff6b57}
.ot-tag{display:inline-block;font-size:11px;font-weight:700;padding:2px 7px;border-radius:999px;background:var(--panel2);color:var(--muted);vertical-align:middle;white-space:nowrap}
.ot-tag.g{background:#2f4a2c;color:#9fe08f}.ot-tag.r{background:#4d2a24;color:#ffab9b}
.ot-rep{background:var(--panel2);border-radius:8px;padding:8px 10px;margin:6px 0;font-size:14px;line-height:1.45}.ot-rep.bad{border-left:3px solid #e0644f}.ot-rep.good{border-left:3px solid #5bbf5a}
.ot-rep ul{margin:6px 0 0;padding-left:18px}.ot-rep li{margin:3px 0}
.ot-dim{color:var(--muted)}
.ot-co{display:inline-block;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.88em;font-weight:700;background:var(--panel2);border:1px solid var(--line);border-radius:6px;padding:0 5px;white-space:nowrap}
.ot-chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px}.ot-chips button{background:var(--panel2);color:var(--text);border:1px solid var(--line);border-radius:999px;padding:5px 10px;font:inherit;font-size:12px;cursor:pointer}
.ot-chips button.on{background:var(--accent);color:#1d1a15;border-color:transparent}
.ot-badge{display:inline-block;min-width:18px;padding:0 5px;margin-left:6px;border-radius:999px;background:#e0644f;color:#fff;font-size:11px;font-style:normal;line-height:18px;text-align:center}
.ot-msg{background:#3a3222;border:1px solid var(--accent);border-radius:10px;padding:10px 12px;margin:0 0 12px}
.ot-sum{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:0 0 14px}.ot-sum>div{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px;text-align:center}
.ot-sum b{display:block;font-size:22px}.ot-sum b i{font-style:normal;color:var(--muted);font-size:15px;margin:0 2px}.ot-sum small{color:var(--muted);font-size:12px}
.ot-tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:0 0 6px}
.ot-tile{position:relative;display:flex;flex-direction:column;align-items:flex-start;gap:2px;text-align:left;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px;color:var(--text);font:inherit;cursor:pointer}
.ot-tile:hover,.ot-op:hover,.ot-pz:hover,.ot-sc:hover{border-color:var(--accent)}
.ot-tile span{font-size:20px;color:var(--accent)}.ot-tile b{font-size:15px}.ot-tile small{color:var(--muted);font-size:12px}
.ot-tile em{position:absolute;top:8px;right:8px;font-style:normal;background:#e0644f;color:#fff;border-radius:999px;font-size:12px;font-weight:800;padding:1px 7px}
.ot-ops{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:10px;margin-bottom:8px}
.ot-op{display:flex;gap:10px;align-items:center;text-align:left;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:8px;color:var(--text);font:inherit;cursor:pointer}
.ot-op .ot-mini{width:76px;flex:none}.ot-opi{flex:1;min-width:0}.ot-opi b{display:block;font-size:15px}.ot-opi small{display:block;color:var(--muted);font-size:12px;margin:2px 0 6px}.ot-opi .due{color:#ffab9b;font-weight:700}
.ot-bar{height:6px;background:var(--panel2);border-radius:99px;overflow:hidden}.ot-bar i{display:block;height:100%;background:var(--accent);border-radius:99px}
.ot-mini{display:grid;grid-template-columns:repeat(8,1fr);aspect-ratio:1;border-radius:4px;overflow:hidden;width:100%}
.ot-mini i{position:relative;display:block;aspect-ratio:1;background:var(--light)}.ot-mini i.d{background:var(--dark)}.ot-mini i.m{box-shadow:inset 0 0 0 100px rgba(255,214,80,.38)}
.ot-mini i>*{position:absolute;inset:4%;width:92%;height:92%}
.ot-foot{color:var(--muted);font-size:13px;line-height:1.5;margin:14px 0 4px}
.ot-lead{line-height:1.55;margin:0 0 12px}
.ot-study{display:grid;grid-template-columns:minmax(220px,320px) 1fr;gap:14px;margin-bottom:10px}
.ot-bwrap{display:flex;flex-direction:column;gap:8px}.ot-nav{display:flex;gap:6px}.ot-nav button{flex:1;background:var(--panel2);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:6px;font:inherit;cursor:pointer}
.ot-note{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:8px 10px;font-size:14px;line-height:1.45;min-height:44px}
.ot-moves{max-height:420px;overflow:auto;display:flex;flex-direction:column;gap:4px;padding-right:4px}
.ot-moves button{display:flex;gap:8px;align-items:baseline;text-align:left;background:var(--panel);border:1px solid transparent;border-radius:8px;padding:6px 8px;color:var(--text);font:inherit;cursor:pointer}
.ot-moves button b{flex:none;min-width:58px;font-size:14px}.ot-moves button small{color:var(--muted);font-size:12px;line-height:1.4}.ot-moves button.me b{color:var(--accent)}.ot-moves button.on{border-color:var(--accent);background:var(--panel2)}
.ot-row{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}
.ot-btn{background:var(--panel2);color:var(--text);border:1px solid var(--line);border-radius:10px;padding:9px 13px;font:inherit;font-weight:700;cursor:pointer}
.ot-btn.go{background:var(--accent);color:#1d1a15;border-color:transparent}.ot-btn.big{font-size:16px;padding:12px 22px}.ot-btn.locked{opacity:.7}
.ot-lines{display:flex;flex-direction:column;gap:6px}.ot-line{display:flex;align-items:center;gap:8px;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:6px 8px}.ot-line.on{border-color:var(--accent)}
.ot-ln{flex:1;min-width:0;text-align:left;background:none;border:0;color:var(--text);font:inherit;cursor:pointer;padding:2px}.ot-ln b{display:block}.ot-ln small{display:block;font-size:12px;color:var(--muted);margin-top:2px}
.ot-mini-btn{background:var(--panel2);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font:inherit;font-size:13px;cursor:pointer}
.ot-list{margin:0 0 8px;padding-left:20px;line-height:1.55}.ot-list li{margin:4px 0}
.ot-pzs{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin-bottom:8px}
.ot-pz{display:flex;flex-direction:column;gap:4px;text-align:left;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:8px;color:var(--text);font:inherit;cursor:pointer}
.ot-pz b{font-size:13px}.ot-pz small{color:var(--muted);font-size:11px}.ot-pz.done{border-color:#3f6b3a}
.ot-scs{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:8px;margin-bottom:10px}
.ot-sc{text-align:left;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:9px 11px;color:var(--text);font:inherit;cursor:pointer}.ot-sc b{display:block;font-size:14px}.ot-sc small{color:var(--muted);font-size:12px}
.ot-sc.on{border-color:var(--accent);background:#3b3324;box-shadow:0 0 0 1px var(--accent)}
@media (max-width:640px){.ot-tiles{grid-template-columns:repeat(2,1fr)}.ot-sum{grid-template-columns:repeat(2,1fr)}.ot-study{grid-template-columns:1fr}.ot-moves{max-height:260px}}
`;
const st=document.createElement('style');st.id='otCss';st.textContent=css;document.head.appendChild(st);
})();
