// Thème de Noël : actif du 1er au 25 décembre (heure de Paris), puis se retire tout seul.
// Purement décoratif : aucun clic intercepté, rien d'enregistré. Aperçu hors période : ?noel=1 ; désactiver : ?noel=0
function noelActive(now = new Date()){
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Paris',month:'numeric',day:'numeric'}).formatToParts(now);
  const month = +parts.find(p=>p.type==='month').value, day = +parts.find(p=>p.type==='day').value;
  return month===12 && day<=25;
}
(()=>{
  if(typeof document==='undefined')return;
  const flag=new URLSearchParams(location.search).get('noel');
  if(flag==='0'||(flag!=='1'&&!noelActive()))return;
  const preview=flag==='1';
  const calm=matchMedia('(prefers-reduced-motion: reduce)').matches;
  const rand=(a,b)=>a+Math.random()*(b-a);
  const timers=new Set();
  const later=(fn,ms)=>{const t=setTimeout(()=>{timers.delete(t);fn();},ms);timers.add(t);};

  const css=`
  #noel-layer{position:fixed;inset:0;pointer-events:none;z-index:9000;overflow:hidden}
  #noel-layer *{pointer-events:none;user-select:none}
  .noel-flake{position:absolute;top:-24px;color:#8fb8de;opacity:.75;text-shadow:0 0 2px rgba(255,255,255,.9);animation:noel-fall linear infinite}
  html[data-theme="dark"] .noel-flake{color:#fff;opacity:.6;text-shadow:none}
  @keyframes noel-fall{from{transform:translate3d(0,-5vh,0) rotate(0)}50%{transform:translate3d(var(--sway),50vh,0) rotate(180deg)}to{transform:translate3d(0,105vh,0) rotate(360deg)}}
  .noel-sleigh{position:absolute;left:100vw;white-space:nowrap;font-size:30px;line-height:1;animation:noel-cross 16s linear forwards}
  .noel-sleigh .noel-bob{display:inline-block;animation:noel-bob 1.2s ease-in-out infinite}
  .noel-sleigh .noel-santa{position:relative;display:inline-block;margin-left:-22px;top:-14px;font-size:24px}
  .noel-sleigh .noel-trail{font-size:16px;opacity:.85;margin-left:4px}
  @keyframes noel-cross{to{transform:translateX(calc(-100vw - 100%))}}
  @keyframes noel-bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}
  .noel-elf{position:absolute;font-size:38px;line-height:1;transition:transform .7s cubic-bezier(.3,1.4,.5,1)}
  .noel-elf.left{left:0;transform:translateX(-110%) rotate(25deg)}
  .noel-elf.right{right:0;transform:translateX(110%) rotate(-25deg) scaleX(-1)}
  .noel-elf.left.peek{transform:translateX(-38%) rotate(25deg)}
  .noel-elf.right.peek{transform:translateX(38%) rotate(-25deg) scaleX(-1)}
  .noel-santa-peek{position:absolute;right:18px;bottom:0;font-size:44px;line-height:1;transform:translateY(110%);transition:transform .8s cubic-bezier(.3,1.3,.5,1)}
  .noel-santa-peek.peek{transform:translateY(22%)}
  .noel-bubble{position:absolute;right:52px;bottom:62px;padding:5px 9px;border-radius:12px;background:#fff;color:#b42318;font:800 13px system-ui,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.18);opacity:0;transition:opacity .3s}
  .noel-santa-peek.peek+.noel-bubble{opacity:1;transition-delay:.6s}
  `;
  const style=document.createElement('style');style.id='noel-style';style.textContent=css;
  const layer=document.createElement('div');layer.id='noel-layer';layer.setAttribute('aria-hidden','true');

  function snow(){
    const count=calm?10:(innerWidth<600?22:34);
    for(let i=0;i<count;i++){
      const f=document.createElement('span');f.className='noel-flake';
      f.textContent=Math.random()<.6?'❄':'•';
      f.style.left=`${rand(0,100)}vw`;f.style.fontSize=`${rand(9,20)}px`;
      f.style.setProperty('--sway',`${rand(-40,40)}px`);
      if(calm){f.style.animation='none';f.style.top=`${rand(0,95)}vh`;}
      else{f.style.animationDuration=`${rand(9,18)}s`;f.style.animationDelay=`${-rand(0,18)}s`;}
      layer.appendChild(f);
    }
  }
  function sleigh(){
    if(!document.hidden){
      const s=document.createElement('div');s.className='noel-sleigh';s.style.top=`${rand(8,26)}vh`;
      s.innerHTML='<span class="noel-bob">🦌🦌🦌🛷</span><span class="noel-santa noel-bob">🎅</span><span class="noel-trail">✨✨</span>';
      s.addEventListener('animationend',e=>{if(e.animationName==='noel-cross')s.remove();});
      layer.appendChild(s);
    }
    later(sleigh,rand(35000,60000));
  }
  function elf(){
    if(!document.hidden){
      const e=document.createElement('div');e.className=`noel-elf ${Math.random()<.5?'left':'right'}`;
      e.textContent='🧝';e.style.top=`${rand(30,72)}vh`;layer.appendChild(e);
      requestAnimationFrame(()=>requestAnimationFrame(()=>e.classList.add('peek')));
      later(()=>e.classList.remove('peek'),2600);
      later(()=>e.remove(),3600);
    }
    later(elf,rand(12000,24000));
  }
  function santa(){
    if(!document.hidden){
      const s=document.createElement('div');s.className='noel-santa-peek';s.textContent='🎅';
      const b=document.createElement('div');b.className='noel-bubble';b.textContent='Ho ho ho !';
      layer.append(s,b);
      requestAnimationFrame(()=>requestAnimationFrame(()=>s.classList.add('peek')));
      later(()=>s.classList.remove('peek'),3200);
      later(()=>{s.remove();b.remove();},4200);
    }
    later(santa,rand(50000,80000));
  }
  function stop(){timers.forEach(clearTimeout);timers.clear();layer.remove();style.remove();clearInterval(watch);}
  // Retrait automatique à minuit le 26 même si l'application reste ouverte.
  const watch=setInterval(()=>{if(!preview&&!noelActive())stop();},10*60*1000);

  function start(){
    document.head.appendChild(style);document.body.appendChild(layer);snow();
    if(calm)return;
    later(sleigh,3000);later(elf,7000);later(santa,20000);
  }
  if(document.body)start();else document.addEventListener('DOMContentLoaded',start);
})();
