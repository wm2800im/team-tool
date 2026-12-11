import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.18.0/firebase-app.js';
import { getMessaging, getToken, deleteToken, onMessage, isSupported as messagingSupported } from 'https://www.gstatic.com/firebasejs/12.18.0/firebase-messaging.js';
import {
  getAuth, signInAnonymously, onAuthStateChanged, setPersistence, browserLocalPersistence
} from 'https://www.gstatic.com/firebasejs/12.18.0/firebase-auth.js';
import {
  getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, getDoc, getDocFromServer, getDocs, setDoc, deleteDoc, updateDoc, writeBatch, runTransaction,
  onSnapshot, serverTimestamp, query, where, documentId
} from 'https://www.gstatic.com/firebasejs/12.18.0/firebase-firestore.js';
import {
  HISTORY_LIVE_START, makeArchiveBaseline, splitBaselineParts, combineBaselineParts,
  isValidBaseline, selectFreshBaseline, applyArchiveBaseline, replaceLiveEntries, auditEntries, auditChange
} from './quota-core.mjs';
const ENV = globalThis.COVOIT_ENV || {};
const firebaseConfig = ENV.firebaseConfig || {};
const APP_VERSION = ENV.version || '4.8.1';
const IS_TEST = ENV.environment === 'test';
const VAPID_KEY = ENV.vapidKey || '';
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
let db;
try{
  db=initializeFirestore(app,{localCache:persistentLocalCache({tabManager:persistentMultipleTabManager()})});
}catch(e){
  console.warn('Cache Firestore persistant indisponible, repli mémoire.',e);
  db=getFirestore(app);
}
let messaging = null;
let messagingSwRegistration = null;
let currentFcmToken = null;
let messagingForegroundListenerBound = false;
let notificationRepairInFlight = false;
let notificationRepairLastAt = 0;

const PEOPLE = ['aurelien','etienne','igor','ludo','stephane'];
const LABELS = {aurelien:'Aurélien',etienne:'Étienne',igor:'Igor',ludo:'Ludo',stephane:'Stéphane'};
const INITIAL = {aurelien:'A',etienne:'E',igor:'I',ludo:'L',stephane:'S'};
const STATUS = {
  present:{label:'Présent',cls:'present'}, absent:{label:'Absent',cls:'absent'},
  alone:{label:'Seul',cls:'alone'}, time:{label:'Impératif',cls:'time'}, missing:{label:'Non renseigné',cls:'missing'}
};
const LATE_UNKNOWN = 'late_unknown';
const timeLabel = value => value===LATE_UNKNOWN ? '?' : (value||'');


let authUser = null;
let profileId = null;
let linkedProfileId = null;
let profiles = new Map();
let availability = new Map();
let legacyStatus = new Map();
let compatibilities = new Map();
let plans = new Map();
let tripDays = new Map();
let preferences = new Map();
let calendarConfig = {exceptions:[]};
let unsubscribers = [];
let installPrompt = null;
let initializedSnapshots = new Set();
let tripDaysReady = false;
let legacyStatusReady = false;
let appUiInitialized = false;
let accessUiInitialized = false;
let editingGroupId = null;
let editingGroupDate = null;
let delleTrips = new Map();
let delleTripsReady = false;
let delleTripsError = '';
let delleUnsubscribe = null;

// Quota-safe : les données historiques (avant septembre 2026) sont compactées
// dans 5 petits documents de configuration. Les collections volumineuses ne sont
// ensuite écoutées en temps réel que pour la période récente.
const QUOTA_BASELINE_DOC_IDS={
  meta:'quotaBaselineMetaV2',trips:'quotaBaselineTripsV2',availability:'quotaBaselineAvailabilityV2',
  legacyStatus:'quotaBaselineLegacyV2',plans:'quotaBaselinePlansV2'
};
const QUOTA_DIRTY_PLAN_ID='_quotaBaselineDirtyV1';
const QUOTA_LOCAL_KEY=`covoiturage:${firebaseConfig.projectId}:quotaBaselineV2`;
let quotaBaseline=null;
let quotaBaselineReady=false;
let quotaBaselinePromise=null;
let quotaBaselineRebuildTimer=null;

const snapshotEntries=snap=>snap.docs.map(d=>[d.id,d.data()]);
const plainDocs=snap=>snap.docs.map(d=>({id:d.id,data:d.data()}));
const liveCollection=name=>query(collection(db,name),where(documentId(),'>=',HISTORY_LIVE_START));
const archiveCollection=name=>query(collection(db,name),where(documentId(),'<',HISTORY_LIVE_START));

function applyQuotaBaseline(baseline){
  if(!isValidBaseline(baseline,HISTORY_LIVE_START))throw new Error('Baseline historique invalide.');
  applyArchiveBaseline(baseline,{tripDays,availability,legacyStatus,plans});
  quotaBaseline=baseline;quotaBaselineReady=true;
  try{localStorage.setItem(QUOTA_LOCAL_KEY,JSON.stringify(baseline));}catch(e){console.warn('Cache historique local',e);}
  console.info('[quota-safe] baseline prête',baseline.counts||{});
  return baseline;
}
function readLocalQuotaBaseline(){
  try{const raw=localStorage.getItem(QUOTA_LOCAL_KEY);if(!raw)return null;const b=JSON.parse(raw);return isValidBaseline(b,HISTORY_LIVE_START)?b:null;}catch(e){return null;}
}
async function readServerQuotaBaseline(){
  const names=Object.keys(QUOTA_BASELINE_DOC_IDS);
  const snaps=await Promise.all(names.map(name=>getDoc(doc(db,'config',QUOTA_BASELINE_DOC_IDS[name]))));
  if(snaps.some(x=>!x.exists()))return null;
  const parts=Object.fromEntries(names.map((name,i)=>{const part=snaps[i].data();if(typeof part.rowsJson==='string')part.rows=JSON.parse(part.rowsJson);return [name,part];}));
  // Au premier lancement d'un nouveau mois, la baseline du mois précédent
  // est volontairement ignorée puis reconstruite avec la nouvelle frontière.
  if(Object.values(parts).some(part=>part?.liveStart!==HISTORY_LIVE_START))return null;
  return combineBaselineParts(parts,HISTORY_LIVE_START);
}
async function publishQuotaBaseline(baseline){
  if(linkedProfileId!=='igor')return false;
  const parts=splitBaselineParts(baseline),batch=writeBatch(db);
  for(const [name,id] of Object.entries(QUOTA_BASELINE_DOC_IDS)){const {rows,...meta}=parts[name];batch.set(doc(db,'config',id),{...meta,...(rows?{rowsJson:JSON.stringify(rows)}:{}),updatedAt:serverTimestamp()});}
  await batch.commit();return true;
}
async function rebuildQuotaBaseline({publish=true}={}){
  const [tripSnap,availSnap,legacySnap,planSnap]=await Promise.all([
    getDocs(archiveCollection('tripDays')),getDocs(archiveCollection('availability')),
    getDocs(archiveCollection('legacyStatus')),getDocs(archiveCollection('plans'))
  ]);
  const now=Date.now();
  const baseline=makeArchiveBaseline({
    tripDaysDocs:plainDocs(tripSnap),availabilityDocs:plainDocs(availSnap),legacyStatusDocs:plainDocs(legacySnap),plansDocs:plainDocs(planSnap),
    liveStart:HISTORY_LIVE_START,generatedAtMs:now,generation:`${now}-${authUser?.uid?.slice(0,8)||'local'}`
  });
  applyQuotaBaseline(baseline);
  if(publish&&linkedProfileId==='igor'){
    try{await publishQuotaBaseline(baseline);}
    catch(e){
      console.warn('Publication de la baseline différée : la copie locale reste utilisable.',e);
      setTimeout(()=>publishQuotaBaseline(baseline).catch(err=>console.warn('Nouvelle tentative de publication baseline',err)),1500);
    }
  }
  return baseline;
}
const quotaDirtyRef=()=>doc(db,'plans',QUOTA_DIRTY_PLAN_ID);
async function readQuotaDirtyAtMs(){
  const snap=await getDoc(quotaDirtyRef());
  return snap.exists()?Number(snap.data()?.dirtyAtMs||0):0;
}
async function markQuotaBaselineDirty(dirtyAtMs=Date.now()){
  await setDoc(quotaDirtyRef(),{quotaBaselineDirty:true,dirtyAtMs,updatedBy:profileId||linkedProfileId||null,updatedAt:serverTimestamp()},{merge:true});
  return dirtyAtMs;
}
async function ensureQuotaBaseline(){
  if(quotaBaselinePromise)return quotaBaselinePromise;
  quotaBaselinePromise=(async()=>{
    const local=readLocalQuotaBaseline();if(local)applyQuotaBaseline(local);
    try{
      const [server,dirtyAtMs]=await Promise.all([readServerQuotaBaseline(),readQuotaDirtyAtMs()]);
      const freshest=selectFreshBaseline(local,server,dirtyAtMs,HISTORY_LIVE_START);
      if(freshest){
        if(!local||freshest.generation!==local.generation)applyQuotaBaseline(freshest);
        if(!server&&linkedProfileId==='igor')setTimeout(()=>publishQuotaBaseline(freshest).catch(err=>console.warn('Publication baseline locale',err)),0);
        return freshest;
      }
      return await rebuildQuotaBaseline({publish:linkedProfileId==='igor'});
    }catch(e){
      const recovered=readLocalQuotaBaseline();
      if(recovered){
        applyQuotaBaseline(recovered);
        console.warn('Baseline serveur indisponible au démarrage, récupération locale réussie.',e);
        if(linkedProfileId==='igor')setTimeout(()=>publishQuotaBaseline(recovered).catch(err=>console.warn('Publication baseline récupérée',err)),0);
        return recovered;
      }
      throw e;
    }
  })();
  try{return await quotaBaselinePromise;}finally{quotaBaselinePromise=null;}
}
function scheduleQuotaBaselineRebuild(date){
  if(!date||date>=HISTORY_LIVE_START)return;
  const dirtyAtMs=Date.now();
  const dirtyWrite=markQuotaBaselineDirty(dirtyAtMs).catch(e=>{console.warn('Marqueur historique',e);return dirtyAtMs;});
  if(linkedProfileId!=='igor')return;
  clearTimeout(quotaBaselineRebuildTimer);
  quotaBaselineRebuildTimer=setTimeout(async()=>{
    await dirtyWrite;
    await rebuildQuotaBaseline({publish:true}).catch(e=>console.warn('Rebuild baseline historique',e));
  },900);
}

const $ = id => document.getElementById(id);
const qsa = sel => [...document.querySelectorAll(sel)];
const label = id => LABELS[id] || profiles.get(id)?.name || id;
const canonical = arr => [...new Set(arr)].sort((a,b)=>label(a).localeCompare(label(b),'fr'));
const groupCode = arr => canonical(arr).map(p=>INITIAL[p]||'?').join('');
const tripGroupsForDate = d => tripDays.get(d)?.groups || [];
const iso = d => {
  const x = new Date(d);
  const y = x.getFullYear(), m = String(x.getMonth()+1).padStart(2,'0'), day = String(x.getDate()).padStart(2,'0');
  return `${y}-${m}-${day}`;
};
const fromISO = s => new Date(`${s}T12:00:00`);
const addDays = (d,n) => { const x=new Date(d); x.setDate(x.getDate()+n); return x; };
// Le covoiturage fonctionne sur l'heure locale France/Suisse (même fuseau horaire).
// On ne dépend volontairement pas du fuseau configuré sur le navigateur/appareil,
// afin d'éviter un décalage de date autour de minuit.
const APP_TIME_ZONE = 'Europe/Paris';
const appNowParts = () => {
  const parts = new Intl.DateTimeFormat('fr-FR', {
    timeZone: APP_TIME_ZONE,
    year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', hourCycle:'h23'
  }).formatToParts(new Date());
  const get = type => parts.find(p=>p.type===type)?.value;
  return { year:Number(get('year')), month:Number(get('month')), day:Number(get('day')), hour:Number(get('hour')) };
};
const appTodayISO = () => {
  const n=appNowParts();
  return `${n.year}-${String(n.month).padStart(2,'0')}-${String(n.day).padStart(2,'0')}`;
};
const todayISO = () => appTodayISO();
const isWeekend = d => d.getDay()===0 || d.getDay()===6;
function easterSunday(year){
  const a=year%19,b=Math.floor(year/100),c=year%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),month=Math.floor((h+l-7*m+114)/31),day=((h+l-7*m+114)%31)+1;
  return new Date(year,month-1,day,12,0,0);
}
function juraHolidaySet(year){
  const e=easterSunday(year), dates=[`${year}-01-01`,`${year}-01-02`,`${year}-05-01`,`${year}-06-23`,`${year}-08-01`,`${year}-08-15`,`${year}-11-01`,`${year}-12-25`];
  [-2,1,39,50,60].forEach(n=>dates.push(iso(addDays(e,n))));
  return new Set(dates);
}
function calendarException(date){ return (calendarConfig?.exceptions||[]).find(x=>x.date===date)||null; }
function isWorkingDayISO(ds){
  const ex=calendarException(ds); if(ex?.type==='on')return true; if(ex?.type==='off')return false;
  const d=fromISO(ds); if(isWeekend(d))return false; return !juraHolidaySet(d.getFullYear()).has(ds);
}
const nextCarpoolISO = () => {
  const n=appNowParts(); let d=fromISO(appTodayISO()); if(n.hour>=9)d=addDays(d,1);
  while(!isWorkingDayISO(iso(d)))d=addDays(d,1); return iso(d);
};
const isPastDate = ds => ds < todayISO();
function tripValidationRule(ds,today,hour,isTest){
  if(isTest)return true;
  if(ds<today)return true;
  if(ds>today)return false;
  return hour>=7;
}
function tripValidationAvailability(ds){
  const now=appNowParts();
  const allowed=tripValidationRule(ds,appTodayISO(),now.hour,IS_TEST);
  return {allowed,message:allowed?'':`Validation possible à partir de ${fmtDate(ds)} à 7h.`};
}
// Avant l'heure de validation, chacun peut seulement se désigner lui-même
// conducteur : personne ne peut imposer le volant à un autre membre.
function driverChangeRule(group,newDriver,actor,validationOpen){
  const members=group?.members||group?.participants||[];
  if(!members.includes(newDriver))return false;
  if(newDriver===(group?.driver||group?.driverId))return true;
  if(validationOpen)return true;
  return newDriver===actor;
}
// L'heure réelle s'applique aussi en TEST pour pouvoir éprouver la règle.
function driverChoiceOpen(ds){
  const now=appNowParts();
  return tripValidationRule(ds,appTodayISO(),now.hour,false);
}
function canChangeDriver(ds,group,newDriver){
  if(newDriver!==(group?.driver||group?.driverId)&&!hasCar(ds,newDriver))return false;
  return driverChangeRule(group,newDriver,profileId,driverChoiceOpen(ds));
}
function driverLockMessage(ds){
  return `Jusqu’à ${fmtDate(ds)} 7h, chacun peut seulement se proposer lui-même comme conducteur.`;
}
function driverOptionsHtml(ds,g){
  return canonical(g.members).map(p=>`<option value="${p}" ${g.driver===p?'selected':''} ${canChangeDriver(ds,g,p)?'':'disabled'}>${label(p)}${hasCar(ds,p)?'':' · sans voiture'}</option>`).join('');
}
function driverSelectLocked(ds,g){
  return !canonical(g.members).some(p=>p!==g.driver&&canChangeDriver(ds,g,p));
}
const fmtDate = (s, opts={weekday:'long',day:'numeric',month:'long'}) => fromISO(s).toLocaleDateString('fr-FR',opts);
const nowYear = () => appTodayISO().slice(0,4);
const currentYM = () => appTodayISO().slice(0,7);
const availKey = (date,pid) => `${date}_${pid}`;
const compatKey = (date,owner,responder) => `${date}_${owner}_${responder}`;
const legacyKey = (date,pid) => `${date}_${pid}`;
const baseAppUrl = () => `${location.origin}${location.pathname.replace(/index\.html$/,'').replace(/\/$/,'')}/`;

function toast(msg){
  const el=$('toast'); el.textContent=msg; el.classList.add('show'); clearTimeout(toast._t); toast._t=setTimeout(()=>el.classList.remove('show'),2400);
}
function setLoading(title,text=''){
  $('loadingOverlay').style.display='grid'; $('loadingTitle').textContent=title; $('loadingText').textContent=text;
}
function hideLoading(){ $('loadingOverlay').style.display='none'; }
function showAccess(message=''){
  $('appShell').style.display='none'; $('accessScreen').style.display='block'; hideLoading();
  if(message){$('accessError').style.display='block';$('accessError').textContent=message}else $('accessError').style.display='none';
}
function showApp(){ $('accessScreen').style.display='none'; $('appShell').style.display='block'; }
function statusMeta(v){
  if(!v)return STATUS.missing;
  const car=isAvailable(v)&&v.noCar===true?' · sans voiture':'';
  if(v.status==='time')return {label:`Impératif ${timeLabel(v.time)}`.trim()+car,cls:'time'};
  const base=STATUS[v.status]||STATUS.missing;
  return car?{...base,label:base.label+car}:base;
}
function isAvailable(v){ return !!v && (v.status==='present'||v.status==='time'); }
// « Pas de voiture » ne vaut que pour le jour saisi ; les dates passées restent libres.
function hasCar(date,pid){ return isPastDate(date)||getAvail(date,pid)?.noCar!==true; }
function getAvail(date,pid){ return availability.get(availKey(date,pid)) || null; }
function getCompat(date,owner,responder){ return compatibilities.get(compatKey(date,owner,responder)) || null; }

async function start(){
  try{
    initAccessUI();
    setLoading('Connexion à la base commune…','Identification de cet appareil.');
    await setPersistence(auth,browserLocalPersistence);
    if(!auth.currentUser) await signInAnonymously(auth);
    authUser = auth.currentUser;
    if(!authUser){
      await new Promise((resolve,reject)=>{
        const off=onAuthStateChanged(auth,u=>{ if(u){authUser=u;off();resolve();}},reject);
      });
    }
    await resolveDeviceIdentity();
    if(!profileId) return;
    launchLinkedApp();
  }catch(err){
    console.error(err);
    showAccess(`Connexion impossible : ${friendlyError(err)}`);
  }
}

function launchLinkedApp(){
  if(appUiInitialized) return;
  appUiInitialized=true;
  showApp();
  linkedProfileId = linkedProfileId || profileId;
  $('identityName').textContent=label(profileId);
  initStaticUI();
  initSettingsUI();
  setLoading('Optimisation des données…','Préparation de l’historique local.');
  ensureQuotaBaseline().then(()=>{
    subscribeSharedData();
    subscribeDellePrivate();
  }).catch(err=>{
    console.error('Quota baseline',err);
    showConnectionAlert('Historique optimisé indisponible · mode de secours');
    quotaBaselineReady=false;
    subscribeSharedData();
    subscribeDellePrivate();
  });
}

function initAccessUI(){
  if(accessUiInitialized) return;
  accessUiInitialized=true;
  const input=$('deviceInviteInput');
  const linkBtn=$('linkDeviceBtn');
  const pasteBtn=$('pasteInviteBtn');
  if(linkBtn) linkBtn.addEventListener('click',linkDeviceFromInput);
  if(input) input.addEventListener('keydown',e=>{if(e.key==='Enter')linkDeviceFromInput();});
  if(pasteBtn) pasteBtn.addEventListener('click',async()=>{
    try{
      const txt=await navigator.clipboard.readText();
      if(txt){ input.value=txt.trim(); input.focus(); }
    }catch(e){
      input.focus();
      showAccessError('Le collage automatique est bloqué par le navigateur. Fais un appui long dans le champ puis « Coller ».');
    }
  });
}

function showAccessError(message=''){
  const el=$('accessError');
  if(!el) return;
  el.style.display=message?'block':'none';
  el.textContent=message;
}

function extractInviteToken(raw){
  const value=(raw||'').trim();
  if(!value) return null;
  try{
    const u=new URL(value);
    const token=u.searchParams.get('invite');
    if(token) return token.trim();
  }catch(e){}
  const m=value.match(/[?&]invite=([^&#]+)/i);
  if(m) return decodeURIComponent(m[1]).trim();
  // Les tokens générés par l'application sont 48 caractères hexadécimaux.
  if(/^[a-f0-9]{48}$/i.test(value)) return value.toLowerCase();
  return null;
}

async function associateInviteToken(invite){
  const invRef=doc(db,'invitations',invite);
  const invSnap=await getDoc(invRef);
  if(!invSnap.exists() || invSnap.data().active!==true){
    throw new Error('Ce lien personnel est invalide ou a été désactivé. Demande un nouveau lien à Igor.');
  }
  const pid=invSnap.data().profileId;
  await setDoc(doc(db,'deviceLinks',authUser.uid),{
    profileId:pid, inviteToken:invite, createdAt:serverTimestamp(), userAgent:navigator.userAgent.slice(0,300)
  });
  profileId=pid; linkedProfileId=pid;
  return pid;
}

async function linkDeviceFromInput(){
  const input=$('deviceInviteInput');
  const token=extractInviteToken(input?.value);
  showAccessError('');
  if(!token){
    showAccessError('Colle le lien personnel complet reçu sur WhatsApp, ou uniquement son code d’invitation.');
    return;
  }
  try{
    setLoading('Liaison de cet appareil…','Vérification du lien personnel.');
    const pid=await associateInviteToken(token);
    cleanInviteParam();
    launchLinkedApp();
    toast(`Cet appareil est maintenant associé à ${label(pid)}.`);
  }catch(e){
    console.error(e);
    showAccess(e?.message || friendlyError(e));
  }
}

async function resolveDeviceIdentity(){
  const uid=authUser.uid;
  const linkRef=doc(db,'deviceLinks',uid);
  const linkSnap=await getDoc(linkRef);
  const params=new URLSearchParams(location.search);
  const invite=params.get('invite');
  if(linkSnap.exists()){
    profileId=linkSnap.data().profileId; linkedProfileId=profileId;
    if(invite) cleanInviteParam();
    return;
  }
  if(!invite){ showAccess(); return; }
  setLoading('Association de cet appareil…','Vérification du lien personnel.');
  try{
    const pid=await associateInviteToken(invite);
    cleanInviteParam();
    toast(`Cet appareil est maintenant associé à ${label(pid)}.`);
  }catch(e){
    showAccess(e?.message || friendlyError(e));
  }
}
function cleanInviteParam(){
  const u=new URL(location.href); u.searchParams.delete('invite'); history.replaceState({},'',u.pathname+u.search+u.hash);
}
function friendlyError(err){
  const c=err?.code||'';
  if(c.includes('permission-denied')) return 'accès refusé par les règles Firestore.';
  if(c.includes('network-request-failed')||c.includes('unavailable')) return 'réseau indisponible.';
  return err?.message||String(err);
}

function activePage(id){ return $(id)?.classList.contains('active'); }
function refreshForData(name){
  if(!profileId || $('appShell').style.display==='none')return;
  if(name==='profiles'){ $('identityName').textContent=label(profileId); renderSettings(); return; }
  if(name==='availability'){ if(activePage('tomorrow'))renderTomorrow(); if(activePage('planning'))renderPlanning(); if(activePage('groups'))renderGroups(); if(activePage('history'))renderSummary(); return; }
  if(name==='legacyStatus'){ if(activePage('tomorrow'))renderTomorrow(); if(activePage('groups'))renderGroups(); if(activePage('history'))renderSummary(); return; }
  if(name==='compatibilities'){ if(activePage('tomorrow'))renderTomorrow(); if(activePage('groups'))renderGroups(); return; }
  if(name==='plans'){ if(activePage('tomorrow'))renderTomorrow(); if(activePage('groups'))renderGroups(); return; }
  if(name==='tripDays'){ if(activePage('tomorrow'))renderTomorrow(); if(activePage('groups'))renderGroups(); if(activePage('history')){renderSummary();renderHistory();} return; }
  if(name==='preferences'){ applyTheme(); renderSettings(); return; }
  if(name==='calendar'){ if(activePage('tomorrow'))renderTomorrow(); if(activePage('planning'))renderPlanning(); if(activePage('groups'))renderGroups(); if(activePage('admin'))renderAdmin(); }
}
function subscribeSharedData(){
  setLoading('Chargement du prochain covoiturage…','Synchronisation des disponibilités.');
  let initialRendered=false;
  let deferredStarted=false;
  const criticalNames=['profiles','availability','compatibilities','plans','preferences','calendar'];
  const largeRef=name=>quotaBaselineReady?liveCollection(name):collection(db,name);
  const mergeOrReplace=(map,snap)=>{
    if(quotaBaselineReady)replaceLiveEntries(map,snapshotEntries(snap),HISTORY_LIVE_START);
    else{map.clear();snapshotEntries(snap).forEach(([id,data])=>map.set(id,data));}
  };
  const startDeferred=()=>{
    if(deferredStarted)return;
    deferredStarted=true;
    const begin=()=>{
      watch('legacyStatus',largeRef('legacyStatus'),snap=>{mergeOrReplace(legacyStatus,snap);legacyStatusReady=true;});
    };
    if('requestIdleCallback' in window) requestIdleCallback(begin,{timeout:1200});
    else setTimeout(begin,150);
  };
  const completeInitial=()=>{
    if(initialRendered || !criticalNames.every(name=>initializedSnapshots.has(name)))return;
    initialRendered=true;
    applyTheme();renderTomorrow();renderSettings();hideLoading();startDeferred();
  };
  const watch=(name,ref,handler)=>{
    const off=onSnapshot(ref,snap=>{handler(snap);initializedSnapshots.add(name);completeInitial();if(initialRendered)refreshForData(name);},err=>{console.error(name,err);showConnectionAlert('Erreur de synchronisation');});
    unsubscribers.push(off);
  };
  watch('tripDays',largeRef('tripDays'),snap=>{mergeOrReplace(tripDays,snap);tripDaysReady=true;});
  watch('profiles',collection(db,'profiles'),snap=>{profiles=new Map(snap.docs.map(d=>[d.id,d.data()]));});
  watch('availability',largeRef('availability'),snap=>{mergeOrReplace(availability,snap);});
  watch('compatibilities',largeRef('compatibilities'),snap=>{mergeOrReplace(compatibilities,snap);});
  watch('plans',largeRef('plans'),snap=>{mergeOrReplace(plans,snap);});
  watch('preferences',collection(db,'preferences'),snap=>{preferences=new Map(snap.docs.map(d=>[d.id,d.data()]));});
  const offCalendar=onSnapshot(doc(db,'config','calendar'),snap=>{calendarConfig=snap.exists()?snap.data():{exceptions:[]};initializedSnapshots.add('calendar');completeInitial();if(initialRendered)refreshForData('calendar');},err=>{console.error('calendar',err);initializedSnapshots.add('calendar');completeInitial();});
  unsubscribers.push(offCalendar);
}

function initStaticUI(){
  fillTimeSelect($('timeLimit'),'16:15'); fillTimeSelect($('rangeTime'),'16:15');
  const unknownHelp=document.createElement('div'); unknownHelp.id='timeUnknownHelp'; unknownHelp.className='small muted'; unknownHelp.textContent='? = heure de départ inconnue, dépendante de la situation.'; unknownHelp.style.display='none'; $('timeLimit').insertAdjacentElement('afterend',unknownHelp);
  $('timeLimit').addEventListener('change',syncUnknownTimeHelp);
  const t=nextCarpoolISO(); $('groupDate').value=t; $('rangeStart').value=t; $('rangeEnd').value=iso(addDays(fromISO(t),4));
  qsa('#nav button[data-page]').forEach(b=>b.addEventListener('click',()=>openPage(b.dataset.page)));
  qsa('.status-btn').forEach(b=>b.addEventListener('click',()=>handleTomorrowStatus(b.dataset.status)));
  $('saveTime').addEventListener('click',()=>setAvailability(nextCarpoolISO(),'time',$('timeLimit').value));
  $('noCarToggle')?.addEventListener('change',()=>{const ds=nextCarpoolISO(),v=getAvail(ds,profileId);if(!isAvailable(v))return;setAvailability(ds,v.status,v.time,{noCar:$('noCarToggle').checked});});
  $('rangeStatus').addEventListener('change',()=>{$('rangeTimeField').style.display=$('rangeStatus').value==='time'?'flex':'none';});
  $('applyRange').addEventListener('click',applyRange); $('groupDate').addEventListener('change',renderGroups); $('addGroup').addEventListener('click',addSelectedGroup); $('validateTrips').addEventListener('click',validateTrips);
  $('summaryPeriod').addEventListener('change',()=>{renderSummary();renderHistory();}); $('historyFilter').addEventListener('input',renderHistory); $('groupBalanceFilter')?.addEventListener('input',()=>renderGroupCounterSummary(flattenTrips())); $('exportHistory').addEventListener('click',exportHistoryCSV); $('installBtn').addEventListener('click',installPwa);
  $('menuBtn').addEventListener('click',openSettingsMenu); $('closeMenuBtn').addEventListener('click',closeSettingsMenu); $('menuBackdrop').addEventListener('click',closeSettingsMenu); $('openAdminBtn').addEventListener('click',()=>{closeSettingsMenu();openPage('admin');});
  $('aboutToggle').addEventListener('click',()=>{const details=$('aboutDetails');const open=details.style.display!=='none';details.style.display=open?'none':'block';$('aboutToggle').classList.toggle('open',!open);});
  $('donateBtn').addEventListener('click',()=>{const el=$('coffeeThanks');if(el){el.style.display='block';setTimeout(()=>{el.style.display='none';},3500);}});
  $('notificationsToggle').addEventListener('change',toggleNotifications); $('localNotificationTestBtn')?.addEventListener('click',testLocalNotification); $('copyFcmTokenBtn')?.addEventListener('click',copyFcmToken); qsa('[data-theme]').forEach(b=>b.addEventListener('click',()=>saveTheme(b.dataset.theme)));
  $('addCalendarException').addEventListener('click',addCalendarException); $('exportTestSnapshot').addEventListener('click',exportTestSnapshot); $('importTestSnapshot').addEventListener('click',importTestSnapshot); $('adminBroadcastTestBtn')?.addEventListener('click',queueAdminBroadcastTest);
  $('testUserSwitch').addEventListener('change',()=>switchTestUser($('testUserSwitch').value));
  setInterval(()=>{ if($('tomorrow')?.classList.contains('active')) renderTomorrow(); },60000);
  window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();installPrompt=e;$('installBtn').style.display='inline-block';});
  if('serviceWorker' in navigator) navigator.serviceWorker.register('./service-worker.js').catch(console.warn);
  initMessaging().catch(console.warn);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)recheckNotificationState({silent:true}).catch(console.warn);});
  window.addEventListener('pageshow',()=>recheckNotificationState({silent:true}).catch(console.warn));
}
function syncUnknownTimeHelp(){const help=$('timeUnknownHelp');if(help)help.style.display=$('timeLimit')?.value===LATE_UNKNOWN?'block':'none';}
function fillTimeSelect(sel,value='16:15'){
  sel.innerHTML='';
  const start=15*60+15, end=18*60;
  for(let total=start;total<=end;total+=15){
    const h=Math.floor(total/60),m=total%60;
    const v=`${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;
    const o=document.createElement('option');o.value=v;o.textContent=v;sel.appendChild(o);
  }
  const late=document.createElement('option');late.value=LATE_UNKNOWN;late.textContent=timeLabel(LATE_UNKNOWN);sel.appendChild(late);
  sel.value=[...sel.options].some(o=>o.value===value)?value:'16:15';
}
function openPage(page){
  qsa('.page').forEach(x=>x.classList.toggle('active',x.id===page)); qsa('#nav button[data-page]').forEach(x=>x.classList.toggle('active',x.dataset.page===page));
  if(page==='tomorrow')renderTomorrow(); if(page==='planning')renderPlanning(); if(page==='groups')renderGroups(); if(page==='history'){renderSummary();renderHistory();} if(page==='admin')renderAdmin();
}
async function handleTomorrowStatus(st){
  const ds=nextCarpoolISO();
  if(st==='time'){
    const v=getAvail(ds,profileId);
    const selected=(v?.status==='time'&&v?.time)?v.time:'16:15';
    $('timeLimit').value=selected;
    $('timeBox').style.display='flex';
    syncUnknownTimeHelp();
    if(v?.status!=='time'||v?.time!==selected) await setAvailability(ds,'time',selected);
    return;
  }
  $('timeBox').style.display='none';await setAvailability(ds,st,null);
}
async function setAvailability(date,status,time=null,{noCar}={}){
  const key=availKey(date,profileId), previous=availability.get(key);
  const carless=(status==='present'||status==='time')&&(noCar??previous?.noCar===true);
  const optimistic={date,profileId,status,time:status==='time'?time:null,...(carless?{noCar:true}:{}),updatedByUid:authUser.uid};
  availability.set(key,optimistic);
  if(activePage('tomorrow'))renderTomorrow(); if(activePage('planning'))renderPlanning(); if(activePage('groups'))renderGroups(); if(activePage('history'))renderSummary();
  toast(`${fmtDate(date,{weekday:'short',day:'numeric',month:'short'})} : ${statusMeta(optimistic).label} · enregistrement…`);
  try{
    await setDoc(doc(db,'availability',key),{...optimistic,updatedAt:serverTimestamp()});
    scheduleQuotaBaselineRebuild(date);toast('✓ Enregistré');
  }catch(e){
    if(previous)availability.set(key,previous);else availability.delete(key);
    refreshForData('availability'); alert(friendlyError(e));
  }
}
async function clearAvailability(date){
  const key=availKey(date,profileId),previous=availability.get(key); availability.delete(key); refreshForData('availability'); toast('Saisie supprimée · enregistrement…');
  try{await deleteDoc(doc(db,'availability',key));scheduleQuotaBaselineRebuild(date);toast('✓ Enregistré');}catch(e){if(previous)availability.set(key,previous);refreshForData('availability');alert(friendlyError(e));}
}

function renderAll(){
  if(!profileId||$('appShell').style.display==='none')return;
  $('identityName').textContent=label(profileId); renderTomorrow(); renderPlanning(); renderGroups(); renderSummary(); renderHistory(); renderSettings();
  if($('admin')?.classList.contains('active'))renderAdmin();
}
function acceptedImperativeTimes(date,responder){
  const times=[];
  PEOPLE.filter(owner=>owner!==responder).forEach(owner=>{
    const ov=getAvail(date,owner); if(ov?.status!=='time')return;
    const c=getCompat(date,owner,responder);
    if(c?.ownerTime===ov.time&&c.response==='yes')times.push(timeLabel(ov.time));
  });
  return [...new Set(times)].sort();
}
function collectiveStatusMeta(date,pid,v){
  const base=statusMeta(v);
  if(v?.status!=='present')return base;
  const times=acceptedImperativeTimes(date,pid);
  return times.length?{label:`Présent ${times.join(' / ')}${v.noCar===true?' · sans voiture':''}`,cls:'present'}:base;
}

function renderTomorrow(){
  const ds=nextCarpoolISO(); $('tomorrowTitle').textContent=fmtDate(ds); $('tomorrowSubtitle').textContent='Prochain jour travaillé';
  const mine=getAvail(ds,profileId),mineMeta=statusMeta(mine);
  qsa('.status-btn').forEach(b=>b.classList.toggle('selected',mine?.status===b.dataset.status));
  $('timeBox').style.display=mine?.status==='time'?'flex':'none'; if(mine?.status==='time')$('timeLimit').value=mine.time||'16:15'; syncUnknownTimeHelp();
  const noCarBox=$('noCarBox'); if(noCarBox){noCarBox.style.display=isAvailable(mine)?'flex':'none'; $('noCarToggle').checked=mine?.noCar===true;}
  const mineSummary=$('myTomorrowSummary'); if(mineSummary)mineSummary.textContent='';
  const box=$('collectiveTomorrow');box.innerHTML='';let answered=0;
  PEOPLE.forEach(p=>{const v=getAvail(ds,p);if(v)answered++;const m=collectiveStatusMeta(ds,p,v);const row=document.createElement('div');row.className='person-row compact-person';row.innerHTML=`<div class="avatar">${INITIAL[p]}</div><div class="grow"><strong>${label(p)}</strong></div><span class="pill ${m.cls}">${m.label}</span>`;box.appendChild(row);});
  const count=document.createElement('div');count.className='responses-count';count.textContent=`${answered}/5 renseignés`;box.appendChild(count); renderTimeCompatibility(ds,mine); renderQuickProposal(ds); renderDellePrivate(ds); renderUnvalidatedTripAlert();
}
function renderTimeCompatibility(ds,mine){
  const box=$('timeCompatibilityBox');
  if(!mine || !isAvailable(mine)){box.style.display='none';box.innerHTML='';return;}
  const constraints=PEOPLE.filter(p=>p!==profileId).map(p=>({p,v:getAvail(ds,p)})).filter(x=>x.v?.status==='time');
  if(!constraints.length){box.style.display='none';box.innerHTML='';return;}
  box.style.display='block';
  box.innerHTML='<strong>Impératifs horaires des collègues</strong><div class="small muted">Réponds uniquement pour les horaires qui te concernent.</div>';
  constraints.forEach(({p,v})=>{
    const r=getCompat(ds,p,profileId); const current=(r&&r.ownerTime===v.time)?r.response:null;
    const item=document.createElement('div');item.className='compat-item';
    const lateUnknown=v.time===LATE_UNKNOWN;
    const constraintText=lateUnknown
      ? `<strong>${label(p)}</strong> veut partir tard, à une heure inconnue.`
      : `<strong>${label(p)}</strong> veut partir à <strong>${timeLabel(v.time)}</strong>.`;
    const question=lateUnknown
      ? `Peux-tu partir avec ${label(p)} malgré cette incertitude ?`
      : `Peux-tu partir avec ${label(p)} à cet horaire ?`;
    item.innerHTML=`<div>${constraintText}</div><div class="small muted">${question}</div>
      <div class="compat-actions"><button class="compat-btn yes ${current==='yes'?'selected':''}" data-owner="${p}" data-answer="yes">✅ Oui</button><button class="compat-btn no ${current==='no'?'selected':''}" data-owner="${p}" data-answer="no">❌ Non</button></div>`;
    box.appendChild(item);
  });
  box.querySelectorAll('.compat-btn').forEach(b=>b.addEventListener('click',()=>saveCompatibility(ds,b.dataset.owner,b.dataset.answer)));
}
async function saveCompatibility(date,owner,response){
  const ownerV=getAvail(date,owner); if(ownerV?.status!=='time')return; const key=compatKey(date,owner,profileId),previous=compatibilities.get(key);
  const optimistic={date,ownerId:owner,responderId:profileId,response,ownerTime:ownerV.time}; compatibilities.set(key,optimistic);
  if(activePage('tomorrow'))renderTomorrow(); if(activePage('groups'))renderGroups(); toast(response==='yes'?'Compatibilité validée · enregistrement…':'Incompatibilité enregistrée · enregistrement…');
  try{await setDoc(doc(db,'compatibilities',key),{...optimistic,updatedAt:serverTimestamp()});toast('✓ Enregistré');}
  catch(e){if(previous)compatibilities.set(key,previous);else compatibilities.delete(key);refreshForData('compatibilities');alert(friendlyError(e));}
}


function unvalidatedTripWhenLabel(ds){
  const today=todayISO(),yesterday=iso(addDays(fromISO(today),-1));
  if(ds===today)return 'd’aujourd’hui';
  if(ds===yesterday)return 'd’hier';
  return `du ${fmtDate(ds,{weekday:'long',day:'numeric',month:'long'})}`;
}
function previousWorkingDayISO(ds){
  let d=addDays(fromISO(ds),-1);
  while(!isWorkingDayISO(iso(d)))d=addDays(d,-1);
  return iso(d);
}
function recentUnvalidatedTripDate(){
  if(!tripDaysReady)return null;
  const ds=previousWorkingDayISO(nextCarpoolISO());
  if(tripGroupsForDate(ds).length)return null;
  const proposal=proposalForDate(ds);
  return proposal.groups?.length?ds:null;
}
function renderUnvalidatedTripAlert(){
  const box=$('unvalidatedTripAlert');if(!box)return;
  box.innerHTML='';
  const ds=recentUnvalidatedTripDate();if(!ds)return;
  const when=unvalidatedTripWhenLabel(ds);
  box.innerHTML=`<div class="notice unvalidated-trip-notice"><div class="grow"><strong>⚠️ Trajet ${when} non validé</strong><div class="small muted">La dernière proposition est prête à être vérifiée.</div></div><button id="openUnvalidatedTrip" class="btn secondary smallbtn" type="button">Valider</button></div>`;
  $('openUnvalidatedTrip').addEventListener('click',()=>openUnvalidatedTrip(ds));
}
async function openUnvalidatedTrip(ds){
  try{
    if(!currentPlan(ds).length){
      const proposal=proposalForDate(ds);
      if(proposal.groups?.length&&!proposal.pending)await savePlan(ds,proposal.groups);
    }
    $('groupDate').value=ds;
    openPage('groups');
    renderGroups();
    toast(`Proposition chargée pour ${fmtDate(ds,{weekday:'long',day:'numeric',month:'long'})}.`);
  }catch(e){alert(friendlyError(e));}
}

function workingDays(start,count){
  const out=[];let d=fromISO(start);while(out.length<count){const ds=iso(d);if(isWorkingDayISO(ds))out.push(ds);d=addDays(d,1);}return out;
}
function renderPlanning(){
  const list=$('plannerList'); if(!list)return; list.innerHTML='';
  workingDays(nextCarpoolISO(),15).forEach(ds=>{
    const v=getAvail(ds,profileId); const row=document.createElement('div');row.className='planner-row';
    row.innerHTML=`<strong>${fmtDate(ds,{weekday:'short',day:'numeric',month:'short'})}</strong>
      <select data-day="${ds}" class="planner-select input"><option value="">Non renseigné</option><option value="present">Présent</option><option value="absent">Absent</option><option value="alone">Seul</option><option value="time">Impératif horaire</option></select>`;
    const sel=row.querySelector('select');sel.value=v?.status||'';
    if(v?.status==='time'){
      const ts=document.createElement('select');ts.className='planner-time input';fillTimeSelect(ts,v.time||'16:15');
      ts.addEventListener('change',()=>setAvailability(ds,'time',ts.value));row.appendChild(ts);
    }
    sel.addEventListener('change',()=>{
      if(!sel.value) clearAvailability(ds);
      else if(sel.value==='time') setAvailability(ds,'time',v?.time||'16:15');
      else setAvailability(ds,sel.value,null);
    });
    list.appendChild(row);
  });
}
async function applyRange(){
  const a=$('rangeStart').value,b=$('rangeEnd').value,st=$('rangeStatus').value,tm=$('rangeTime').value;
  if(!a||!b||a>b){alert('Vérifie les dates.');return;}
  const jobs=[];let d=fromISO(a),end=fromISO(b),n=0,archiveTouched=false,firstArchiveDate=null;
  while(d<=end){
    const ds=iso(d);
    if(isWorkingDayISO(ds)){
      jobs.push(setDoc(doc(db,'availability',availKey(ds,profileId)),{date:ds,profileId,status:st,time:st==='time'?tm:null,updatedAt:serverTimestamp(),updatedByUid:authUser.uid}));
      if(ds<HISTORY_LIVE_START){archiveTouched=true;firstArchiveDate=firstArchiveDate||ds;}
      n++;
    }
    d=addDays(d,1);
  }
  try{await Promise.all(jobs);if(archiveTouched)scheduleQuotaBaselineRebuild(firstArchiveDate);toast(`${n} jour(s) renseigné(s).`);}catch(e){alert(friendlyError(e));}
}

function currentPlan(date){ return plans.get(date)?.groups || []; }
function recordUpdateMillis(record){
  const stamp=record?.updatedAt;
  if(typeof stamp?.toMillis==='function')return stamp.toMillis();
  if(typeof stamp?.seconds==='number')return stamp.seconds*1000;
  return 0;
}
function savedPlanNeedsAvailabilityRefresh(date,saved){
  if(isPastDate(date)||!saved.length)return false;
  const active=PEOPLE.filter(p=>isAvailable(getAvail(date,p)));
  const activeSet=new Set(active);
  const listed=saved.flatMap(g=>g.members||[]);
  if(new Set(listed).size!==listed.length)return true;
  if(saved.some(g=>(g.members||[]).length<2||!g.members.includes(g.driver)))return true;
  if(listed.some(p=>!activeSet.has(p)))return true;
  // Une personne devenue présente après la dernière modification du plan doit être intégrée.
  // Une exclusion volontaire antérieure reste possible pendant la constitution manuelle des groupes.
  const planUpdated=recordUpdateMillis(plans.get(date));
  return !!planUpdated&&active.some(p=>!listed.includes(p)&&recordUpdateMillis(getAvail(date,p))>planUpdated);
}
function updatedProposalFromSaved(date,saved){
  const proposal=autoSuggestedGroups(date);
  // Conserver le conducteur choisi si son ancien groupe a encore au moins deux membres communs.
  for(const group of proposal.groups){
    const original=saved.map(g=>({
      group:g,
      overlap:(g.members||[]).filter(p=>group.members.includes(p)).length
    })).filter(x=>group.members.includes(x.group.driver)&&getAvail(date,x.group.driver)?.noCar!==true).sort((a,b)=>b.overlap-a.overlap)[0];
    if(original?.overlap>=2)group.driver=original.group.driver;
  }
  return {...proposal,saved:false,groupRejected:[],refreshed:true};
}
function displayedPlan(date){
  const saved=currentPlan(date);
  if(!saved.length||!savedPlanNeedsAvailabilityRefresh(date,saved))return withCarDrivers(date,saved);
  return updatedProposalFromSaved(date,saved).groups;
}

function explicitIncompatibilities(date,members){
  const out=[];
  members.forEach(owner=>{
    const ov=getAvail(date,owner); if(ov?.status!=='time')return;
    members.filter(r=>r!==owner).forEach(responder=>{
      const rv=getAvail(date,responder); if(!isAvailable(rv))return;
      const c=getCompat(date,owner,responder);
      if(c?.ownerTime===ov.time && c.response==='no') out.push({owner,responder,time:ov.time});
    });
  }); return out;
}
function unknownCompatibilities(date,members){
  const out=[];
  members.forEach(owner=>{
    const ov=getAvail(date,owner); if(ov?.status!=='time')return;
    members.filter(r=>r!==owner).forEach(responder=>{
      const rv=getAvail(date,responder); if(!isAvailable(rv))return;
      const c=getCompat(date,owner,responder);
      if(!c || c.ownerTime!==ov.time) out.push({owner,responder,time:ov.time});
    });
  }); return out;
}
function renderGroups(){
  if(!$('availablePeople'))return;
  if(!tripDaysReady){
    $('availablePeople').innerHTML='<div class="empty">Chargement des compteurs de rotation…</div>';
    if($('draftGroups'))$('draftGroups').innerHTML='';
    if($('validatedTodayInfo'))$('validatedTodayInfo').innerHTML='';
    if($('addGroup'))$('addGroup').disabled=true;
    if($('validateTrips'))$('validateTrips').disabled=true;
    return;
  }
  if($('addGroup'))$('addGroup').disabled=false;
  const ds=$('groupDate').value||nextCarpoolISO();
  const past=isPastDate(ds); const groups=displayedPlan(ds);
  const editing=(editingGroupDate===ds)?groups.find(g=>g.id===editingGroupId):null;
  if(editingGroupDate===ds&&editingGroupId&&!editing){editingGroupId=null;editingGroupDate=null;}
  const assigned=new Set(groups.filter(g=>!editing||g.id!==editing.id).flatMap(g=>g.members));
  const box=$('availablePeople');box.innerHTML='';
  PEOPLE.forEach(p=>{
    const v=getAvail(ds,p),m=statusMeta(v),selectedForEdit=!!editing?.members?.includes(p);
    const can=!assigned.has(p) && (past || isAvailable(v));
    const row=document.createElement('label');row.className='person-row';
    const info=assigned.has(p)?'Déjà dans un autre groupe':selectedForEdit?'Dans le groupe à modifier':(past?`${m.label} · saisie a posteriori`:m.label);
    const checked=assigned.has(p)||selectedForEdit||(!editing&&can),disabled=assigned.has(p)||!can;
    row.innerHTML=`<input type="checkbox" class="group-check" value="${p}" ${checked?'checked':''} ${disabled?'disabled':''}><div class="avatar">${INITIAL[p]}</div><div class="grow"><strong>${label(p)}</strong><div class="small muted">${info}</div></div>`;
    box.appendChild(row);
  });
  box.querySelectorAll('.group-check').forEach(c=>c.addEventListener('change',()=>renderGroupCompatibilityMessage(ds)));
  if($('addGroup'))$('addGroup').textContent=editing?'Enregistrer les modifications':'Ajouter le groupe sélectionné';
  renderGroupCompatibilityMessage(ds); renderDraftGroups(ds); renderValidatedInfo(ds);
}
function renderGroupCompatibilityMessage(ds){
  const members=qsa('.group-check:checked:not(:disabled)').map(x=>x.value),msg=$('groupCompatibilityMessage');
  if(members.length<2){msg.innerHTML='';return;}
  if(isPastDate(ds)){
    const unusual=members.filter(p=>!isAvailable(getAvail(ds,p))).map(p=>`${label(p)} (${statusMeta(getAvail(ds,p)).label})`);
    msg.innerHTML=`<div class="notice oknotice"><strong>Saisie a posteriori</strong><div class="small">Tous les covoitureurs peuvent être sélectionnés, même sans statut « Présent ».${unusual.length?` Sélection actuelle : ${unusual.join(' · ')}.`:''}</div></div>`;
    return;
  }
  const bad=explicitIncompatibilities(ds,members),unknown=unknownCompatibilities(ds,members);
  if(bad.length)msg.innerHTML=`<div class="group-error">❌ Groupe incompatible : ${bad.map(x=>`${label(x.responder)} a refusé ${timeLabel(x.time)} avec ${label(x.owner)}`).join(' · ')}</div>`;
  else if(unknown.length)msg.innerHTML=`<div class="group-warning">⚠️ Compatibilité non confirmée : ${unknown.map(x=>`${label(x.responder)} ↔ ${label(x.owner)} ${timeLabel(x.time)}`).join(' · ')}</div>`;
  else msg.innerHTML='';
}
function flattenTrips(){
  const out=[];tripDays.forEach((day,date)=>{(day.groups||[]).forEach((g,i)=>out.push({date,id:g.id||`${date}-${i}`,participants:g.members||g.participants||[],driver:g.driver||g.driverId,source:g.source||day.source||'app'}));});return out;
}
function lastDrivingDateBefore(ds,pid){
  let last='';
  flattenTrips().forEach(t=>{if(t.date<ds&&t.driver===pid&&t.date>last)last=t.date;});
  const scan=v=>{if(v?.profileId===pid&&v?.status==='alone'&&v?.date<ds&&v.date>last)last=v.date;};
  availability.forEach(scan);legacyStatus.forEach(scan);
  return last;
}
function driverSuggestion(ds,members,eligible=members){
  const target=canonical(members).join('|'); const counts=Object.fromEntries(members.map(p=>[p,0]));
  flattenTrips().filter(t=>t.date<ds&&canonical(t.participants).join('|')===target).forEach(t=>{if(t.driver in counts)counts[t.driver]++;});
  // Les compteurs restent ceux du groupe complet ; seuls les membres avec voiture peuvent être suggérés.
  const pool=members.filter(p=>eligible.includes(p)),drivers=pool.length?pool:members;
  const min=Math.min(...drivers.map(p=>counts[p]));let candidates=canonical(drivers.filter(p=>counts[p]===min));
  const lastDriving=Object.fromEntries(candidates.map(p=>[p,lastDrivingDateBefore(ds,p)]));
  if(candidates.length>1){
    const oldest=[...candidates].sort((a,b)=>(lastDriving[a]||'').localeCompare(lastDriving[b]||''))[0];
    const oldestDate=lastDriving[oldest]||'';
    candidates=candidates.filter(p=>(lastDriving[p]||'')===oldestDate);
  }
  return {counts,candidates,key:groupCode(members),lastDriving};
}
async function addSelectedGroup(){
  const ds=$('groupDate').value;const members=qsa('.group-check:checked:not(:disabled)').map(x=>x.value);
  if(members.length<2||members.length>5){alert('Sélectionne entre 2 et 5 personnes.');return;}
  const bad=isPastDate(ds)?[]:explicitIncompatibilities(ds,members);if(bad.length){alert('Ce groupe contient une incompatibilité horaire explicite.');return;}
  if(!isPastDate(ds)&&!members.some(p=>hasCar(ds,p))){alert('Personne dans ce groupe n’a de voiture ce jour-là.');return;}
  const sug=driverSuggestion(ds,members,members.filter(p=>hasCar(ds,p))),current=displayedPlan(ds),editing=(editingGroupDate===ds)?current.find(g=>g.id===editingGroupId):null;
  if(editing){
    const driver=members.includes(editing.driver)&&hasCar(ds,editing.driver)?editing.driver:(sug.candidates[0]||canonical(members)[0]);
    const groups=current.map(g=>g.id===editing.id?{...g,members:canonical(members),driver}:g);
    const overlap=groupsHaveOverlap(groups);if(overlap){alert(`${label(overlap)} apparaît dans plusieurs groupes.`);return;}
    editingGroupId=null;editingGroupDate=null;
    await savePlan(ds,groups);toast('✓ Groupe modifié.');
    return;
  }
  const groups=[...current,{id:crypto.randomUUID(),members:canonical(members),driver:sug.candidates[0]||canonical(members)[0]}];
  await savePlan(ds,groups);toast('Groupe ajouté.');
}
async function savePlan(date,groups){
  const previous=plans.get(date); const normalized=groups.map(g=>({id:g.id||crypto.randomUUID(),members:canonical(g.members),driver:g.driver}));
  plans.set(date,{date,groups:normalized,updatedBy:profileId});
  if(activePage('tomorrow'))renderTomorrow(); if(activePage('groups'))renderGroups();
  try{await setDoc(doc(db,'plans',date),{date,groups:normalized,updatedAt:serverTimestamp(),updatedBy:profileId});scheduleQuotaBaselineRebuild(date);}
  catch(e){if(previous)plans.set(date,previous);else plans.delete(date);refreshForData('plans');throw e;}
}
function renderDraftGroups(ds){
  const box=$('draftGroups'),gs=displayedPlan(ds);box.innerHTML='';
  const validationMessage=$('validationMessage');
  if(!gs.length){
    box.innerHTML='<div class="empty">Aucun groupe prévu.</div>';
    $('validateTrips').style.display='inline-flex';
    $('validateTrips').disabled=true;
    if(validationMessage){validationMessage.textContent='';delete validationMessage.dataset.validationGate;}
    return;
  }
  const validationGate=tripValidationAvailability(ds),multi=gs.length>1;
  $('validateTrips').style.display=multi?'none':'inline-flex';
  $('validateTrips').disabled=!validationGate.allowed;
  if(validationMessage){
    if(!validationGate.allowed){validationMessage.textContent=validationGate.message;validationMessage.dataset.validationGate='1';}
    else if(validationMessage.dataset.validationGate==='1'){validationMessage.textContent='';delete validationMessage.dataset.validationGate;}
  }
  gs.forEach((g,idx)=>{
    const sug=driverSuggestion(ds,g.members,g.members.filter(p=>hasCar(ds,p))),equal=sug.candidates.length>1,vg=validatedGroupForPlan(ds,g),done=isPlannedGroupValidated(ds,g);
    const action=done?'✓ Groupe validé':vg?'↻ Mettre à jour ce groupe':'✓ Valider ce groupe';const div=document.createElement('div');div.className='group-card';div.dataset.groupId=g.id;if(editingGroupDate===ds&&editingGroupId===g.id)div.classList.add('group-card-focus');
    div.innerHTML=`<div class="row" style="justify-content:space-between"><strong>Groupe ${idx+1} · ${sug.key}</strong><button class="btn danger smallbtn del-group" data-id="${g.id}">Supprimer</button></div>
      <div class="group-members">${canonical(g.members).map(p=>`<span class="member-chip">${label(p)}</span>`).join('')}</div>
      <div class="suggestion ${equal?'tie':''}">${equal?`⚖️ Égalité : ${sug.candidates.map(label).join(' / ')}`:`🚗 Conducteur conseillé : ${label(sug.candidates[0])}`}<div class="small">Compteurs : ${canonical(g.members).map(p=>`${label(p)} ${sug.counts[p]}`).join(' · ')}</div></div>
      <div class="field"><label>Conducteur réel / prévu</label><select class="driver-select input" data-id="${g.id}" ${driverSelectLocked(ds,g)?'disabled':''}>${driverOptionsHtml(ds,g)}</select>${driverChoiceOpen(ds)?'':`<div class="small muted">${driverLockMessage(ds)}</div>`}</div>
      ${multi?`<div class="row" style="margin-top:8px"><button class="btn smallbtn validate-one-group" data-id="${g.id}" ${(done||!validationGate.allowed)?'disabled':''}>${action}</button></div>`:''}`;
    box.appendChild(div);
  });
  box.querySelectorAll('.del-group').forEach(b=>b.addEventListener('click',async()=>{if(editingGroupDate===ds&&editingGroupId===b.dataset.id){editingGroupId=null;editingGroupDate=null;}await savePlan(ds,displayedPlan(ds).filter(g=>g.id!==b.dataset.id));toast('Groupe supprimé.');}));
  box.querySelectorAll('.driver-select').forEach(s=>s.addEventListener('change',async()=>{const target=displayedPlan(ds).find(g=>g.id===s.dataset.id);if(!target||!canChangeDriver(ds,target,s.value)){alert(driverLockMessage(ds));renderGroups();return;}const gs=displayedPlan(ds).map(g=>g.id===s.dataset.id?{...g,driver:s.value}:g);try{await savePlan(ds,gs);toast('Conducteur modifié.');}catch(e){alert(friendlyError(e));}}));
  box.querySelectorAll('.validate-one-group').forEach(b=>b.addEventListener('click',async()=>{const planned=displayedPlan(ds),g=planned.find(x=>x.id===b.dataset.id);if(!g)return;b.disabled=true;b.textContent='Enregistrement…';try{await validateSingleGroupForDate(ds,g,planned);}catch(e){alert(friendlyError(e));renderGroups();}}));
}
function groupsHaveOverlap(groups){
  const seen=new Set();for(const g of groups){for(const p of (g.members||g.participants||[])){if(seen.has(p))return p;seen.add(p);}}return null;
}
function groupMembersKey(g){return canonical(g?.members||g?.participants||[]).join('|');}
function validatedGroupForPlan(ds,g){const key=groupMembersKey(g);return tripGroupsForDate(ds).find(v=>groupMembersKey(v)===key)||null;}
function isPlannedGroupValidated(ds,g){const v=validatedGroupForPlan(ds,g);return !!v&&(v.driver||v.driverId)===(g.driver||g.driverId);}
async function assertLiveGroupStatus(date,members,driver=null){
  if(isPastDate(date))return; // Les corrections historiques restent autorisées.
  // Lecture serveur juste avant écriture : le groupe ne peut contenir « Seul » ou « Absent ».
  const current=await Promise.all(members.map(async p=>{
    const snap=await getDocFromServer(doc(db,'availability',availKey(date,p)));
    return {p,v:snap.exists()?snap.data():null};
  }));
  const invalid=current.filter(x=>!isAvailable(x.v));
  if(invalid.length)throw new Error(`Disponibilité modifiée : ${invalid.map(x=>label(x.p)).join(', ')} n'est plus disponible pour le covoiturage. Actualise la proposition.`);
  if(driver&&current.find(x=>x.p===driver)?.v?.noCar===true)throw new Error(`${label(driver)} n’a pas de voiture ce jour-là. Actualise la proposition.`);
  // Vérification des réponses aux impératifs, y compris si l'heure a été modifiée.
  const constraints=[];
  for(const {p:owner,v} of current){
    if(v.status!=='time')continue;
    for(const {p:responder} of current){
      if(responder!==owner)constraints.push({owner,responder,time:v.time});
    }
  }
  const checked=await Promise.all(constraints.map(async c=>{
    const snap=await getDocFromServer(doc(db,'compatibilities',compatKey(date,c.owner,c.responder)));
    return {constraint:c,response:snap.exists()?snap.data():null};
  }));
  const rejected=checked.filter(x=>x.response?.ownerTime===x.constraint.time&&x.response?.response==='no');
  if(rejected.length)throw new Error('Un membre du groupe a refusé un impératif horaire.');
  const unanswered=checked.filter(x=>!x.response||x.response.ownerTime!==x.constraint.time||x.response.response!=='yes');
  if(unanswered.length)throw new Error('Une ou plusieurs réponses aux impératifs sont encore attendues pour ce groupe.');
}

function writeAuditedTrip(tx,ref,day,groups,date){
  const actor=linkedProfileId||profileId,atMs=Date.now(),event=auditChange(day,groups,actor,atMs);
  if(!event)return day;
  const additions={};
  if(!Object.keys(day.tripAudit||{}).length){
    const legacy=auditEntries(day)[0];if(legacy)additions.legacy=legacy;
  }
  const id=crypto.randomUUID();
  additions[id]=event;
  const source=IS_TEST?'test':'app';
  tx.set(ref,{date,groups,source,updatedBy:actor,updatedAt:serverTimestamp(),tripAudit:{...additions,[id]:{...event,at:serverTimestamp()}}},{merge:true});
  return {...day,date,groups,source,updatedBy:actor,updatedAt:atMs,tripAudit:{...day.tripAudit,...additions}};
}

async function validateSingleGroupForDate(ds,g,planGroups=[]){
  const validationGate=tripValidationAvailability(ds);
  if(!validationGate.allowed)throw new Error(validationGate.message);
  const members=canonical(g?.members||g?.participants||[]),driver=g?.driver||g?.driverId;
  if(members.length<2||!members.includes(driver))throw new Error('Ce groupe est invalide.');
  if(!hasCar(ds,driver))throw new Error(`${label(driver)} n’a pas de voiture ce jour-là : choisis un autre conducteur.`);
  if(!isPastDate(ds)){
    if(explicitIncompatibilities(ds,members).length)throw new Error('Ce groupe contient une incompatibilité horaire.');
    if(unknownCompatibilities(ds,members).length)throw new Error('Une ou plusieurs réponses aux impératifs sont encore attendues pour ce groupe.');
  }
  await assertLiveGroupStatus(ds,members,driver);
  const normalizedPlan=(planGroups.length?planGroups:displayedPlan(ds)).map(x=>({id:x.id||crypto.randomUUID(),members:canonical(x.members||x.participants||[]),driver:x.driver||x.driverId}));
  const normalizedGroup={id:g.id||crypto.randomUUID(),members,driver,source:IS_TEST?'test':'app'};
  const tripRef=doc(db,'tripDays',ds),planRef=doc(db,'plans',ds);let merged=[],savedDay;
  await runTransaction(db,async tx=>{
    const snap=await tx.get(tripRef),day=snap.exists()?snap.data():{},existing=day.groups||[];
    const key=groupMembersKey(normalizedGroup);
    const remaining=existing.filter(x=>!((normalizedGroup.id&&x.id===normalizedGroup.id)||groupMembersKey(x)===key));
    const overlap=groupsHaveOverlap([...remaining,normalizedGroup]);
    if(overlap)throw new Error(`${label(overlap)} apparaît déjà dans un autre groupe validé.`);
    merged=[...remaining,normalizedGroup];
    const complete=normalizedPlan.length>0&&normalizedPlan.every(pg=>merged.some(v=>groupMembersKey(v)===groupMembersKey(pg)&&(v.driver||v.driverId)===pg.driver));
    savedDay=writeAuditedTrip(tx,tripRef,day,merged,ds);
    tx.set(planRef,{date:ds,groups:normalizedPlan,validatedAt:complete?serverTimestamp():null,updatedAt:serverTimestamp(),updatedBy:profileId},{merge:true});
  });
  tripDays.set(ds,savedDay);
  plans.set(ds,{date:ds,groups:normalizedPlan,updatedBy:profileId});
  if(activePage('tomorrow'))renderTomorrow();if(activePage('groups')){renderGroups();renderValidatedInfo(ds);}if(activePage('history')){renderSummary();renderHistory();}
  scheduleQuotaBaselineRebuild(ds);toast(`✓ Groupe ${members.map(label).join(' · ')} enregistré`);
}
async function validateTrips(){
  const ds=$('groupDate').value,groups=displayedPlan(ds);if(!groups.length)return;
  if(groups.length>1){$('validationMessage').textContent='Valide chaque groupe séparément avec son bouton.';return;}
  try{await validateGroupsForDate(ds,groups);$('validationMessage').textContent=`${groups.length} trajet(s) validé(s) pour ${fmtDate(ds)}.`;}catch(e){alert(friendlyError(e));}
}
function renderValidatedInfo(ds){
  const groups=tripGroupsForDate(ds),box=$('validatedTodayInfo');
  if(!groups.length){box.innerHTML='';return;}
  const note=displayedPlan(ds).length>1?'Chaque groupe peut être validé ou mis à jour indépendamment.':'Valider de nouveau met à jour le trajet de cette date sans créer de doublon.';
  box.innerHTML=`<div class="notice oknotice"><strong>${groups.length} trajet(s) déjà validé(s)</strong><div class="small">${note}</div></div>`;
}
function loadValidatedIntoPlan(date){
  const groups=tripGroupsForDate(date).map(g=>({id:g.id||crypto.randomUUID(),members:canonical(g.members||g.participants||[]),driver:g.driver||g.driverId}));
  $('groupDate').value=date; if(groups.length)savePlan(date,groups).catch(e=>alert(friendlyError(e)));
  openPage('groups'); renderGroups(); toast('Trajet chargé pour modification.');
}
async function deleteHistoryGroup(date,id){
  if(!tripDays.get(date))return;
  if(!confirm(`Supprimer ce trajet du ${fmtDate(date)} ?`))return;
  try{
    const ref=doc(db,'tripDays',date);
    const saved=await runTransaction(db,async tx=>{
      const snap=await tx.get(ref);if(!snap.exists())return null;
      const day=snap.data(),groups=(day.groups||[]).filter((g,i)=>(g.id||`${date}-${i}`)!==id);
      return writeAuditedTrip(tx,ref,day,groups,date);
    });
    if(saved)tripDays.set(date,saved);else tripDays.delete(date);
    refreshForData('tripDays');scheduleQuotaBaselineRebuild(date);toast('✓ Trajet supprimé');
  }catch(e){alert(friendlyError(e));}
}

function periodMatch(date,period){if(period==='month')return date.startsWith(currentYM());if(period==='year')return date.startsWith(`${nowYear()}-`);return true;}
function renderSummary(){
  if(!$('summaryUser'))return;
  $('summaryUser').textContent=label(profileId);
  if(!tripDaysReady || !legacyStatusReady){
    ['kDriver','kPassenger','kCarpooled','kTracked'].forEach(id=>{if($(id))$(id).textContent='…';});
    return;
  }
  const period=$('summaryPeriod').value;
  let driver=0,passenger=0;const carpoolDates=new Set(); flattenTrips().filter(t=>periodMatch(t.date,period)).forEach(t=>{if(t.participants.includes(profileId)){carpoolDates.add(t.date);if(t.driver===profileId)driver++;else passenger++;}});
  const current=[...availability.values()].filter(v=>v.profileId===profileId&&periodMatch(v.date,period)); const currentByDate=new Map(current.map(v=>[v.date,v]));
  const legacy=[...legacyStatus.values()].filter(v=>v.profileId===profileId&&periodMatch(v.date,period)&&!currentByDate.has(v.date)&&!carpoolDates.has(v.date));
  const trackedDates=new Set(carpoolDates); current.forEach(v=>trackedDates.add(v.date)); legacy.forEach(v=>trackedDates.add(v.date));
  $('kDriver').textContent=driver; $('kPassenger').textContent=passenger; $('kCarpooled').textContent=carpoolDates.size; $('kTracked').textContent=trackedDates.size;
}
function buildHistoryCounterSnapshots(trips){
  const states=new Map(),snapshots=new Map(); const ordered=[...trips].sort((a,b)=>a.date.localeCompare(b.date)||String(a.id).localeCompare(String(b.id)));
  for(const t of ordered){const members=canonical(t.participants),key=members.join('|');let state=states.get(key);if(!state){state=Object.fromEntries(members.map(p=>[p,0]));states.set(key,state);}if(t.driver in state)state[t.driver]++;snapshots.set(`${t.date}|${t.id}`,{...state});}return snapshots;
}

function renderTripAudit(){
  const host=$('tripAuditList');if(!host)return;
  host.replaceChildren();
  if(!tripDaysReady){host.textContent='Chargement du journal…';return;}
  const rows=[];
  tripDays.forEach((day,date)=>auditEntries(day).forEach(event=>rows.push({...event,date})));
  rows.sort((a,b)=>(b.atMs||Date.parse(b.date+'T00:00:00Z'))-(a.atMs||Date.parse(a.date+'T00:00:00Z'))||b.date.localeCompare(a.date));
  const titles={validated:'Validation',modified:'Modification',deleted:'Suppression',legacy:'Dernier enregistrement connu'};
  const describe=groups=>groups.map(g=>g.members.map(label).join(', ')+' (conducteur : '+(g.driver?label(g.driver):'inconnu')+')').join(' ; ');
  const count=$('tripAuditCount');if(count)count.textContent=rows.length>200?`200 / ${rows.length}`:String(rows.length);
  for(const e of rows.slice(0,200)){
    const row=document.createElement('div');row.className='trip-audit-row';
    const title=document.createElement('strong');title.textContent=(titles[e.kind]||'Enregistrement')+' · '+(e.actor?label(e.actor):'Auteur non enregistré');
    const meta=document.createElement('div');meta.className='small muted';meta.textContent='Trajet du '+fmtDate(e.date)+' · '+(e.atMs?new Date(e.atMs).toLocaleString('fr-FR',{timeZone:APP_TIME_ZONE}):'Date d’action inconnue');
    row.append(title,meta);
    for(const [prefix,groups] of [['Avant : ',e.before],['Après : ',e.after]]){
      if(!groups?.length)continue;const line=document.createElement('div');line.className='small';line.textContent=(e.kind==='legacy'?'Trajet enregistré : ':prefix)+describe(groups);row.append(line);
    }
    host.append(row);
  }
  if(!rows.length)host.textContent='Aucun trajet enregistré.';
}

function renderHistory(){
  if(!$('historyList'))return;
  renderTripAudit();
  if(!tripDaysReady){
    $('historyCount').textContent='…';
    $('historyList').innerHTML='<div class="empty">Chargement de l’historique…</div>';
    if($('groupBalanceList'))$('groupBalanceList').innerHTML='<div class="empty">Chargement du bilan…</div>';
    if($('groupBalanceCount'))$('groupBalanceCount').textContent='…';
    return;
  }
  const raw=flattenTrips(),counterSnapshots=buildHistoryCounterSnapshots(raw),all=[...raw].sort((a,b)=>b.date.localeCompare(a.date)); $('historyCount').textContent=all.length; renderQualityChecks(all); renderGroupCounterSummary(raw);
  const q=($('historyFilter').value||'').trim().toLowerCase();let ts=all; if(q)ts=ts.filter(t=>`${t.date} ${groupCode(t.participants)} ${canonical(t.participants).map(label).join(' ')} ${label(t.driver)}`.toLowerCase().includes(q)); ts=ts.slice(0,300);
  $('historyList').innerHTML=ts.map(t=>{const counts=counterSnapshots.get(`${t.date}|${t.id}`)||{};return `<div class="hist-row"><div>${t.date}</div><div><strong>${groupCode(t.participants)}</strong> · ${canonical(t.participants).map(label).join(', ')}</div><div class="driver">🚗 ${label(t.driver)}</div><div class="hist-actions"><button class="btn secondary smallbtn edit-trip" data-date="${t.date}">Modifier</button><button class="btn danger smallbtn delete-trip" data-date="${t.date}" data-id="${t.id}">Suppr.</button></div><div class="hist-counter">Compteurs après ce trajet : ${canonical(t.participants).map(p=>`${label(p)} <strong>${counts[p]||0}</strong>`).join(' · ')}</div></div>`;}).join('')||'<div class="empty">Aucun résultat.</div>';
  $('historyList').querySelectorAll('.edit-trip').forEach(b=>b.addEventListener('click',()=>loadValidatedIntoPlan(b.dataset.date))); $('historyList').querySelectorAll('.delete-trip').forEach(b=>b.addEventListener('click',()=>deleteHistoryGroup(b.dataset.date,b.dataset.id)));
}
function buildCurrentGroupCounters(trips){
  const counters=new Map();
  trips.forEach(t=>{
    const members=canonical(t.participants),key=members.join('|');
    let counts=counters.get(key);
    if(!counts){counts=Object.fromEntries(members.map(p=>[p,0]));counters.set(key,counts);}
    if(t.driver in counts)counts[t.driver]++;
  });
  return counters;
}
function currentGroupCounterSummary(trips){
  return [...buildCurrentGroupCounters(trips).entries()].map(([key,counts])=>{
    const members=key.split('|').filter(Boolean);
    return {members,code:groupCode(members),counts};
  }).sort((a,b)=>a.members.length-b.members.length||a.code.localeCompare(b.code,'fr'));
}
function groupBalanceFilterLetters(value){
  const valid=new Set(PEOPLE.map(p=>INITIAL[p]).filter(Boolean));
  return [...new Set(String(value||'').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').split('').filter(ch=>valid.has(ch)))];
}
function groupBalanceMatches(code,value){
  const letters=groupBalanceFilterLetters(value);
  if(!letters.length)return false;
  const normalized=String(code||'').toUpperCase();
  return letters.every(ch=>normalized.includes(ch));
}
function renderGroupCounterSummary(trips){
  const host=$('groupBalanceList'),countHost=$('groupBalanceCount'),filter=$('groupBalanceFilter');
  if(!host)return;
  const rawFilter=filter?.value||'';
  const letters=groupBalanceFilterLetters(rawFilter);
  if(!letters.length){
    if(countHost)countHost.textContent='—';
    host.innerHTML='<div class="empty">Tape une ou plusieurs initiales : A, E, I, L ou S.</div>';
    return;
  }
  const summaries=currentGroupCounterSummary(trips).filter(item=>groupBalanceMatches(item.code,rawFilter));
  if(countHost)countHost.textContent=`${summaries.length} groupe${summaries.length>1?'s':''}`;
  if(!summaries.length){
    host.innerHTML=`<div class="empty">Aucun groupe ne contient ${letters.join(' · ')}.</div>`;
    return;
  }
  const sections=new Map();
  summaries.forEach(item=>{
    const size=item.members.length;
    if(!sections.has(size))sections.set(size,[]);
    sections.get(size).push(item);
  });
  host.innerHTML=[...sections.entries()].map(([size,items])=>{
    const title=size===2?'Binômes':`Groupes de ${size}`;
    const cards=items.map(({members,code,counts})=>`
      <div class="group-balance-card">
        <div class="group-balance-card-head">
          <strong class="group-balance-code">${code}</strong>
          <span class="small muted">${members.map(label).join(' · ')}</span>
        </div>
        <div class="group-balance-values">
          ${members.map(p=>`<div class="group-balance-value"><span>${label(p)}</span><strong>${counts[p]||0}</strong></div>`).join('')}
        </div>
      </div>`).join('');
    return `<section class="group-balance-section"><div class="group-balance-section-title">${title}</div><div class="group-balance-grid">${cards}</div></section>`;
  }).join('');
}
function exportHistoryCSV(){
  const trips=flattenTrips().sort((a,b)=>a.date.localeCompare(b.date)||String(a.id).localeCompare(String(b.id)));
  const currentCounters=buildCurrentGroupCounters(trips);
  const rows=[['Date','Groupe','Participants','Conducteur','Source']];
  trips.forEach(t=>rows.push([t.date,groupCode(t.participants),canonical(t.participants).map(label).join(' + '),label(t.driver),t.source||'']));

  // Bilan global : une ligne par composition exacte de groupe et une colonne par personne.
  rows.push([]);
  rows.push(['BILAN GLOBAL DES COMPTEURS ACTUELS']);
  rows.push(['Groupe',...PEOPLE.map(label)]);
  const summaries=[...currentCounters.entries()].map(([key,counts])=>{
    const members=key.split('|').filter(Boolean);
    return {code:groupCode(members),counts};
  }).sort((a,b)=>a.code.length-b.code.length||a.code.localeCompare(b.code,'fr'));
  summaries.forEach(({code,counts})=>rows.push([code,...PEOPLE.map(p=>Object.prototype.hasOwnProperty.call(counts,p)?counts[p]:'')]));

  const esc=v=>`"${String(v??'').replaceAll('"','""')}"`;const csv='\ufeff'+rows.map(r=>r.map(esc).join(';')).join('\r\n');
  const blob=new Blob([csv],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=`Historique_Covoiturage_${iso(new Date())}.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);toast('Historique exporté avec le bilan global des compteurs.');
}

async function queueAdminBroadcastTest(){
  if(linkedProfileId!=='igor'){alert('Action réservée à Igor.');return;}
  if(!confirm('Envoyer une notification de test à tous les appareils ayant activé les notifications ?'))return;
  const btn=$('adminBroadcastTestBtn'),state=$('adminBroadcastState');
  if(btn){btn.disabled=true;btn.textContent='Envoi demandé…';}
  if(state)state.textContent='Mise en file d’attente…';
  try{
    const id=`broadcast_${Date.now()}_${crypto.randomUUID().slice(0,8)}`;
    await setDoc(doc(db,'notificationRequests',id),{
      type:'broadcast-test',title:'Covoiturage',body:'Notification de test ✅',status:'pending',createdBy:'igor',createdAt:serverTimestamp()
    });
    if(state)state.textContent='✓ Demande enregistrée. Envoi à tous les appareils activés dans quelques minutes.';
    toast('Notification de test demandée.');
  }catch(e){if(state)state.textContent='Erreur : '+friendlyError(e);alert(friendlyError(e));}
  finally{if(btn){btn.disabled=false;btn.textContent='🔔 Envoyer à tous';}}
}

async function renderAdmin(){
  if(linkedProfileId!=='igor')return; $('inviteList').innerHTML='<div class="muted">Chargement…</div>'; $('deviceList').innerHTML='<div class="muted">Chargement…</div>';
  try{
    const [invSnap,devSnap]=await Promise.all([getDocs(collection(db,'invitations')),getDocs(collection(db,'deviceLinks'))]); const invs=invSnap.docs.map(d=>({token:d.id,...d.data()})); $('inviteList').innerHTML='';
    PEOPLE.forEach(pid=>{const active=invs.filter(x=>x.profileId===pid&&x.active===true).sort((a,b)=>(b.createdAt?.seconds||0)-(a.createdAt?.seconds||0))[0];const div=document.createElement('div');div.className='admin-item';if(active){const url=`${baseAppUrl()}?invite=${active.token}`;div.innerHTML=`<strong>${label(pid)}</strong><div class="linkbox">${url}</div><div class="row"><button class="btn secondary smallbtn copy-invite" data-url="${url}">Copier le lien</button><button class="btn danger smallbtn regen-invite" data-pid="${pid}">Régénérer</button></div>`;}else div.innerHTML=`<strong>${label(pid)}</strong><div class="small muted">Aucun lien actif.</div><button class="btn secondary smallbtn regen-invite" data-pid="${pid}">Créer un lien</button>`;$('inviteList').appendChild(div);});
    $('inviteList').querySelectorAll('.copy-invite').forEach(b=>b.addEventListener('click',async()=>{await navigator.clipboard.writeText(b.dataset.url);toast('Lien copié.');})); $('inviteList').querySelectorAll('.regen-invite').forEach(b=>b.addEventListener('click',()=>regenerateInvite(b.dataset.pid,invs)));
    const devices=devSnap.docs.map(d=>({uid:d.id,...d.data()})); $('deviceList').innerHTML=''; if(!devices.length)$('deviceList').innerHTML='<div class="empty">Aucun appareil.</div>'; devices.sort((a,b)=>label(a.profileId).localeCompare(label(b.profileId),'fr')).forEach(x=>{const div=document.createElement('div');div.className='admin-item';const isCurrent=x.uid===authUser.uid;div.innerHTML=`<div class="row"><strong class="grow">${label(x.profileId)}${isCurrent?' · cet appareil':''}</strong><button class="btn danger smallbtn revoke-device" data-uid="${x.uid}">Révoquer</button></div><div class="small muted">ID : ${x.uid.slice(0,10)}…</div>`;$('deviceList').appendChild(div);}); $('deviceList').querySelectorAll('.revoke-device').forEach(b=>b.addEventListener('click',()=>revokeDevice(b.dataset.uid)));
    renderCalendarExceptions(); $('testImportBlock').style.display=IS_TEST?'flex':'none';
  }catch(e){$('inviteList').innerHTML=`<div class="notice danger">${friendlyError(e)}</div>`;$('deviceList').innerHTML='';}
}
function randomToken(){const b=new Uint8Array(24);crypto.getRandomValues(b);return [...b].map(x=>x.toString(16).padStart(2,'0')).join('');}
async function regenerateInvite(pid,invs=[]){
  if(!confirm(`Régénérer le lien personnel de ${label(pid)} ? Les appareils déjà associés continueront de fonctionner.`))return;
  try{
    const current=invs.filter(x=>x.profileId===pid&&x.active===true);await Promise.all(current.map(x=>updateDoc(doc(db,'invitations',x.token),{active:false,disabledAt:serverTimestamp()})));
    const token=randomToken();await setDoc(doc(db,'invitations',token),{profileId:pid,active:true,createdAt:serverTimestamp(),createdBy:'igor'});toast('Nouveau lien créé.');renderAdmin();
  }catch(e){alert(friendlyError(e));}
}
async function revokeDevice(uid){
  if(!confirm('Révoquer cet appareil ? Il devra réutiliser le lien personnel pour être associé de nouveau.'))return;
  try{await deleteDoc(doc(db,'deviceLinks',uid));toast('Appareil révoqué.');if(uid===authUser.uid){setTimeout(()=>location.reload(),800)}else renderAdmin();}catch(e){alert(friendlyError(e));}
}



function showConnectionAlert(message=''){
  const el=$('connectionAlert'); if(!el)return; el.style.display=message?'block':'none'; el.textContent=message;
}
function openSettingsMenu(){ $('menuBackdrop').style.display='block'; $('sideMenu').classList.add('open'); $('sideMenu').setAttribute('aria-hidden','false'); renderSettings(); }
function closeSettingsMenu(){ $('menuBackdrop').style.display='none'; $('sideMenu').classList.remove('open'); $('sideMenu').setAttribute('aria-hidden','true'); }
function pref(pid=profileId){ return preferences.get(pid)||{theme:'auto',notificationsEnabled:false}; }
function resolvedTheme(theme){ if(theme==='dark'||theme==='light')return theme; return matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'; }
function applyTheme(){ const theme=pref(profileId).theme||'auto'; document.documentElement.dataset.theme=resolvedTheme(theme); qsa('[data-theme]').forEach(b=>b.classList.toggle('active',b.dataset.theme===theme)); }
async function saveTheme(theme){ const previous=pref(profileId),optimistic={...previous,theme};preferences.set(profileId,optimistic);applyTheme();renderSettings();try{await setDoc(doc(db,'preferences',profileId),{theme,updatedAt:serverTimestamp()},{merge:true});}catch(e){preferences.set(profileId,previous);applyTheme();renderSettings();alert(friendlyError(e));} }
function initSettingsUI(){
  $('aboutVersion').textContent=APP_VERSION; $('testBanner').style.display=IS_TEST?'block':'none'; $('testSwitchBlock').style.display=IS_TEST?'block':'none'; $('adminMenuBlock').style.display=linkedProfileId==='igor'?'block':'none';
  if(IS_TEST){$('testUserSwitch').innerHTML=PEOPLE.map(p=>`<option value="${p}">${label(p)}</option>`).join('');$('testUserSwitch').value=profileId;}
  renderSettings();
}
function notificationPermissionState(){
  if(!('Notification' in window))return 'unsupported';
  return Notification.permission||'default';
}
function notificationBlockedHelp(){
  return 'Notifications bloquées dans les réglages de ce téléphone.';
}
function ensureNotificationRecheckButton(){
  const status=$('notificationStatus'); if(!status)return null;
  let btn=$('notificationRecheckBtn');
  if(!btn){
    btn=document.createElement('button');btn.id='notificationRecheckBtn';btn.type='button';btn.className='btn secondary smallbtn';btn.textContent='↻ Revérifier';btn.style.marginTop='8px';
    status.insertAdjacentElement('afterend',btn);
    btn.addEventListener('click',()=>recheckNotificationState({silent:false}));
  }
  return btn;
}
function renderSettings(){
  if(!$('menuProfileName'))return; $('menuProfileName').textContent=IS_TEST&&profileId!==linkedProfileId?`${label(linkedProfileId)} · simulation ${label(profileId)}`:label(profileId); $('aboutVersion').textContent=APP_VERSION;
  $('adminMenuBlock').style.display=linkedProfileId==='igor'?'block':'none'; $('testSwitchBlock').style.display=IS_TEST?'block':'none'; if(IS_TEST)$('testUserSwitch').value=profileId;
  const theme=pref(profileId).theme||'auto'; qsa('[data-theme]').forEach(b=>b.classList.toggle('active',b.dataset.theme===theme));
  const np=pref(linkedProfileId), permission=notificationPermissionState(), simulated=IS_TEST&&profileId!==linkedProfileId;
  const toggle=$('notificationsToggle'), status=$('notificationStatus'), recheck=ensureNotificationRecheckButton();
  let checked=false,disabled=simulated,txt='Désactivé par défaut.',showRecheck=false;
  if(simulated){txt='Repasse sur Igor pour tester les notifications de cet appareil.';}
  else if(permission==='unsupported'){
    disabled=true;txt='Notifications non prises en charge par ce navigateur.';
  }else if(permission==='denied'){
    disabled=true;showRecheck=true;
    txt='⚠️ Notifications bloquées sur cet appareil.';
  }else if(permission==='default'){
    checked=false;showRecheck=np.notificationsEnabled===true;
    txt=np.notificationsEnabled===true?'Notifications à autoriser sur cet appareil.':'Active le rappel pour recevoir les notifications.';
  }else{
    checked=np.notificationsEnabled===true;
    txt=checked?'✓ Rappel activé à 20h · cet appareil est autorisé.':'Notifications autorisées sur cet appareil · rappel désactivé.';
  }
  toggle.checked=checked;toggle.disabled=disabled;status.textContent=txt;
  if(recheck){recheck.style.display=showRecheck?'inline-flex':'none';recheck.textContent=permission==='default'?'🔔 Autoriser les notifications':'↻ Revérifier';}
  const canTestNotifications=!simulated&&permission==='granted'&&np.notificationsEnabled===true;
  const nta=$('notificationTestActions'); if(nta)nta.style.display=canTestNotifications?'flex':'none';
  const localTestBtn=$('localNotificationTestBtn'); if(localTestBtn){localTestBtn.style.display=canTestNotifications?'inline-flex':'none';localTestBtn.textContent='🔔 Tester cet appareil';}
  const copyTokenBtn=$('copyFcmTokenBtn'); if(copyTokenBtn)copyTokenBtn.style.display=(IS_TEST&&canTestNotifications)?'inline-flex':'none';
  $('simulatedBadge').style.display=simulated?'inline-block':'none'; $('simulatedBadge').textContent=simulated?`simule ${label(profileId)}`:'';
  if(canTestNotifications)setTimeout(()=>repairNotificationRegistration({force:false}).catch(e=>console.warn('Notification auto-repair',e)),0);
}
function switchTestUser(pid){ if(!IS_TEST||!PEOPLE.includes(pid))return; profileId=pid; $('identityName').textContent=label(pid); applyTheme(); renderAll(); renderSettings(); closeSettingsMenu(); toast(`Simulation : ${label(pid)}`); }

async function initMessaging(){
  if(!('Notification' in window) || !(await messagingSupported()))return false;
  if(!messaging)messaging=getMessaging(app);
  if('serviceWorker' in navigator && !messagingSwRegistration){
    try{
      messagingSwRegistration=await navigator.serviceWorker.register('./firebase-messaging-sw.js',{scope:'./fcm/',updateViaCache:'none'});
      await messagingSwRegistration.update().catch(()=>{});
    }catch(e){console.warn('FCM SW',e);throw new Error('Le service de notifications n’a pas pu démarrer sur cet appareil.');}
  }
  if(!messagingForegroundListenerBound){
    onMessage(messaging,payload=>toast(payload?.notification?.body||'Nouvelle notification Covoiturage'));
    messagingForegroundListenerBound=true;
  }
  return !!messaging;
}
async function registerCurrentDevicePush(){
  if(!VAPID_KEY||VAPID_KEY.includes('REMPLACER'))throw new Error('La clé Web Push VAPID n’est pas configurée.');
  if(notificationPermissionState()!=='granted')throw new Error(notificationPermissionState()==='denied'?notificationBlockedHelp():'Active d’abord les notifications sur cet appareil.');
  if(!messaging)await initMessaging();
  if(!messagingSwRegistration)throw new Error('Service de notifications indisponible. Recharge l’application puis réessaie.');
  const token=await getToken(messaging,{vapidKey:VAPID_KEY,serviceWorkerRegistration:messagingSwRegistration});
  if(!token)throw new Error('Impossible d’obtenir le jeton de notification de cet appareil.');
  currentFcmToken=token;
  await setDoc(doc(db,'pushTokens',authUser.uid),{profileId:linkedProfileId,token,enabled:true,permission:'granted',userAgent:navigator.userAgent.slice(0,300),updatedAt:serverTimestamp()},{merge:true});
  return token;
}
async function repairNotificationRegistration({force=false}={}){
  if(notificationRepairInFlight)return !!currentFcmToken;
  if(notificationPermissionState()!=='granted'||pref(linkedProfileId).notificationsEnabled!==true||profileId!==linkedProfileId)return false;
  const now=Date.now();if(!force&&now-notificationRepairLastAt<120000)return !!currentFcmToken;
  notificationRepairInFlight=true;
  try{await registerCurrentDevicePush();notificationRepairLastAt=Date.now();return true;}
  finally{notificationRepairInFlight=false;}
}
async function recheckNotificationState({silent=false}={}){
  let permission=notificationPermissionState();
  if(permission==='default'&&!silent){
    try{permission=await Notification.requestPermission();}catch(e){console.warn('Notification permission',e);}
  }
  if(permission==='denied'){
    renderSettings();
    if(!silent)toast('Toujours bloquées · réactive-les dans les réglages du téléphone.');
    return false;
  }
  if(permission==='granted'&&pref(linkedProfileId).notificationsEnabled===true&&profileId===linkedProfileId){
    try{await repairNotificationRegistration({force:true});if(!silent)toast('✓ Notifications prêtes sur cet appareil.');}
    catch(e){console.error(e);if(!silent)toast('Impossible de réactiver les notifications.');}
  }
  renderSettings();return permission==='granted';
}
async function toggleNotifications(){
  const el=$('notificationsToggle'); const enable=el.checked;
  if(IS_TEST&&profileId!==linkedProfileId){renderSettings();alert('Repasse sur Igor pour activer les notifications de cet appareil.');return;}
  try{
    if(enable){
      if(notificationPermissionState()==='denied')throw new Error(notificationBlockedHelp());
      if(!messaging)await initMessaging();
      let permission=notificationPermissionState();
      if(permission==='default')permission=await Notification.requestPermission();
      if(permission!=='granted')throw new Error(permission==='denied'?notificationBlockedHelp():'Autorisation de notification non accordée.');
      await registerCurrentDevicePush();
      await setDoc(doc(db,'preferences',linkedProfileId),{notificationsEnabled:true,updatedAt:serverTimestamp()},{merge:true});
      notificationRepairLastAt=Date.now();toast('✓ Notifications activées sur cet appareil.');
    }else{
      await setDoc(doc(db,'preferences',linkedProfileId),{notificationsEnabled:false,updatedAt:serverTimestamp()},{merge:true});
      await deleteDoc(doc(db,'pushTokens',authUser.uid)).catch(()=>{});
      if(messaging)await deleteToken(messaging).catch(()=>{});
      currentFcmToken=null;notificationRepairLastAt=0;toast('Notifications désactivées.');
    }
  }catch(e){
    console.error(e);renderSettings();
    if(notificationPermissionState()==='denied')toast(notificationBlockedHelp());else alert(e.message||friendlyError(e));
    return;
  }
  renderSettings();
}

async function ensureFcmToken(){
  if(notificationPermissionState()!=='granted')throw new Error(notificationPermissionState()==='denied'?notificationBlockedHelp():'Active d’abord les notifications.');
  return await registerCurrentDevicePush();
}
async function testLocalNotification(){
  try{
    await ensureFcmToken();
    const reg=messagingSwRegistration || await navigator.serviceWorker.ready;
    await reg.showNotification(IS_TEST?'Covoiturage · TEST':'Covoiturage',{body:'Notification de test reçue correctement ✅',icon:'./icon-192.png',badge:'./icon-192.png',tag:'covoiturage-device-test',renotify:true,data:{link:location.href}});
    toast('✓ Test envoyé. Vérifie la notification sur cet appareil.');
  }catch(e){console.error(e);renderSettings();alert(e.message||friendlyError(e));}
}
async function copyFcmToken(){
  try{const token=await ensureFcmToken();await navigator.clipboard.writeText(token);toast('Jeton FCM copié.');}
  catch(e){alert(e.message||friendlyError(e));}
}

function pairExplicitlyIncompatible(date,a,b){
  for(const [owner,responder] of [[a,b],[b,a]]){const ov=getAvail(date,owner);if(ov?.status!=='time')continue;const c=getCompat(date,owner,responder);if(c?.ownerTime===ov.time&&c.response==='no')return true;}return false;
}
function partitionPeople(items){
  const out=[]; function rec(i,groups){if(i===items.length){out.push(groups.map(g=>[...g]));return;}const p=items[i];for(let g=0;g<groups.length;g++){groups[g].push(p);rec(i+1,groups);groups[g].pop();}groups.push([p]);rec(i+1,groups);groups.pop();}rec(0,[]);return out;
}
function globalCompatibilityState(date,people){
  const unknown=unknownCompatibilities(date,people);
  const rejected=explicitIncompatibilities(date,people);
  return {unknown,rejected,pending:unknown.length>0};
}
// PENDING_GROUPS_LOGIC_BEGIN
function pairCompatibilityState(date,a,b){
  let unknown=false,hasConstraint=false;
  for(const [owner,responder] of [[a,b],[b,a]]){
    const ov=getAvail(date,owner),rv=getAvail(date,responder);
    if(ov?.status!=='time'||!isAvailable(rv))continue;
    hasConstraint=true;
    const c=getCompat(date,owner,responder);
    if(!c||c.ownerTime!==ov.time){unknown=true;continue;}
    if(c.response==='no')return {state:'rejected',hasConstraint:true};
    if(c.response!=='yes')unknown=true;
  }
  return {state:unknown?'unknown':'confirmed',hasConstraint};
}
function fullyConfirmedPendingGroup(date,members){
  if(members.length<2||!members.some(p=>getAvail(date,p)?.status==='time'))return false;
  for(let i=0;i<members.length;i++)for(let j=i+1;j<members.length;j++){
    if(pairCompatibilityState(date,members[i],members[j]).state!=='confirmed')return false;
  }
  return true;
}
function pendingConfirmedGroups(date,availablePeople){
  const accepted=acceptedImperativePairs(date,availablePeople);
  let bestGroups=[],bestMissed=Infinity,bestAssigned=-1,bestImperatives=-1,bestGroupCount=Infinity,bestKey='';
  for(const part of partitionPeople(availablePeople)){
    const groups=part.filter(g=>fullyConfirmedPendingGroup(date,g)&&g.some(p=>getAvail(date,p)?.noCar!==true));
    const missed=unsatisfiedAcceptedPairs(groups,accepted);
    const assigned=canonical(groups.flat());
    const imperativeCount=assigned.filter(p=>getAvail(date,p)?.status==='time').length;
    const key=groups.map(g=>canonical(g).join('|')).sort().join('||');
    const better=missed<bestMissed ||
      (missed===bestMissed&&assigned.length>bestAssigned) ||
      (missed===bestMissed&&assigned.length===bestAssigned&&imperativeCount>bestImperatives) ||
      (missed===bestMissed&&assigned.length===bestAssigned&&imperativeCount===bestImperatives&&groups.length<bestGroupCount) ||
      (missed===bestMissed&&assigned.length===bestAssigned&&imperativeCount===bestImperatives&&groups.length===bestGroupCount&&(!bestKey||key<bestKey));
    if(better){bestGroups=groups.map(g=>canonical(g));bestMissed=missed;bestAssigned=assigned.length;bestImperatives=imperativeCount;bestGroupCount=groups.length;bestKey=key;}
  }
  const assigned=new Set(bestGroups.flat());
  const groups=bestGroups.map(g=>{const sug=driverSuggestion(date,g,g.filter(p=>getAvail(date,p)?.noCar!==true));return{id:`auto-${groupCode(g)}`,members:g,driver:sug.candidates[0]||g[0]};});
  return {groups,singles:availablePeople.filter(p=>!assigned.has(p))};
}
// PENDING_GROUPS_LOGIC_END
// Les reponses "oui" sont des engagements de covoiturer avec la personne
// qui a declare l'imperatif, pas de simples compatibilites facultatives.
function acceptedImperativePairs(date,people){
  const pairs=[];
  for(const owner of people){
    const v=getAvail(date,owner);
    if(v?.status!=='time')continue;
    for(const responder of people){
      if(owner===responder)continue;
      const c=getCompat(date,owner,responder);
      if(c?.ownerTime===v.time&&c.response==='yes')pairs.push([owner,responder]);
    }
  }
  return pairs;
}
function unsatisfiedAcceptedPairs(groups,accepted){
  const positions=new Map();
  groups.forEach((members,i)=>members.forEach(p=>positions.set(p,i)));
  return accepted.filter(([owner,responder])=>!positions.has(owner)||!positions.has(responder)||positions.get(owner)!==positions.get(responder)).length;
}
function autoSuggestedGroups(date){
  const availablePeople=PEOPLE.filter(p=>isAvailable(getAvail(date,p))); if(availablePeople.length<2)return {groups:[],singles:availablePeople,pending:false,unknown:[],rejected:[]};
  const state=globalCompatibilityState(date,availablePeople);
  // Tant qu'il manque des réponses, on n'affiche que les noyaux dont toutes les compatibilités sont déjà confirmées.
  // Les personnes refusées ou encore en attente restent hors de ces groupes provisoires.
  if(state.pending){
    const confirmed=pendingConfirmedGroups(date,availablePeople);
    return {groups:confirmed.groups,singles:confirmed.singles,pending:true,unknown:state.unknown,rejected:state.rejected};
  }
  const order=[...availablePeople].sort((a,b)=>{const av=getAvail(date,a),bv=getAvail(date,b);if(av?.status==='time'&&bv?.status!=='time')return -1;if(bv?.status==='time'&&av?.status!=='time')return 1;if(av?.status==='time'&&bv?.status==='time')return (av.time||'').localeCompare(bv.time||'');return label(a).localeCompare(label(b),'fr');});
  const accepted=acceptedImperativePairs(date,availablePeople);
  let best=null,bestMissed=Infinity,bestScore=Infinity;
  for(const part of partitionPeople(order)){
    let invalid=false; for(const g of part){if(g.length>=2&&g.every(p=>getAvail(date,p)?.noCar===true))invalid=true;for(let i=0;i<g.length;i++)for(let j=i+1;j<g.length;j++){if(pairExplicitlyIncompatible(date,g[i],g[j]))invalid=true;}}
    if(invalid)continue;
    // Priorite absolue aux "oui" vers un imperatif : on accepte un conducteur seul
    // plutot que de separer deux personnes qui ont convenu de partir ensemble.
    const missed=unsatisfiedAcceptedPairs(part,accepted);
    // Une personne sans voiture laissée seule ne peut pas venir : à éviter en priorité.
    const carlessAlone=part.filter(g=>g.length===1&&getAvail(date,g[0])?.noCar===true).length;
    const singles=part.filter(g=>g.length===1).length,score=carlessAlone*1000+singles*100+part.length*10;
    if(missed<bestMissed||(missed===bestMissed&&score<bestScore)){bestMissed=missed;bestScore=score;best=part;}
  }
  const part=best||order.map(p=>[p]); const singles=part.filter(g=>g.length===1).flat(); const groups=part.filter(g=>g.length>=2).map(g=>{const sug=driverSuggestion(date,g,g.filter(p=>getAvail(date,p)?.noCar!==true));return{id:`auto-${groupCode(g)}`,members:canonical(g),driver:sug.candidates[0]||canonical(g)[0]};}); return {groups,singles,pending:false,unknown:[],rejected:state.rejected};
}
function proposalForDate(date){
  const saved=withCarDrivers(date,currentPlan(date));
  if(saved.length){
    if(savedPlanNeedsAvailabilityRefresh(date,saved))return updatedProposalFromSaved(date,saved);
    const members=canonical(saved.flatMap(g=>g.members));
    const groupState=globalCompatibilityState(date,members);
    // L'affichage des impératifs concerne tous les présents, même hors du groupe manuel.
    const presentPeople=PEOPLE.filter(p=>isAvailable(getAvail(date,p)));
    const allState=globalCompatibilityState(date,presentPeople);
    return {groups:saved,singles:[],saved:true,pending:groupState.pending,
      unknown:allState.unknown,rejected:allState.rejected,groupRejected:groupState.rejected};
  }
  const auto=autoSuggestedGroups(date);return{...auto,saved:false,groupRejected:[]};
}
// Un conducteur sans voiture ce jour-là est remplacé par la suggestion parmi ceux qui en ont une ;
// la composition du groupe est conservée.
function withCarDrivers(date,groups){
  if(!groups.some(g=>getAvail(date,g.driver)?.noCar===true))return groups;
  return groups.map(g=>{
    if(getAvail(date,g.driver)?.noCar!==true)return g;
    const members=g.members||[],withCar=members.filter(p=>getAvail(date,p)?.noCar!==true);
    if(!withCar.length)return g;
    return {...g,driver:driverSuggestion(date,members,withCar).candidates[0]||withCar[0]};
  });
}
function normalizedGroupSignature(groups){return groups.map(g=>`${canonical(g.members||g.participants||[]).join('|')}>${g.driver||g.driverId||''}`).sort().join('||');}
function validatedSummaryHTML(ds){
  const groups=tripGroupsForDate(ds); if(!groups.length)return '';
  const planned=displayedPlan(ds),partial=planned.length>1&&groups.length<planned.length,title=partial?`✓ ${groups.length}/${planned.length} groupe(s) validé(s)`:'✓ Covoiturage validé';
  const lines=groups.map((g,i)=>{const members=canonical(g.members||g.participants||[]),driver=g.driver||g.driverId,passengers=members.filter(p=>p!==driver);return `<div class="validated-line"><span>${groups.length>1?`<strong>Groupe ${i+1} · </strong>`:''}🚗 <strong>${label(driver)}</strong>${passengers.length?` · Passagers : ${passengers.map(label).join(', ')}`:''}</span></div>`;}).join('');
  return `<div class="validated-summary"><div class="validated-title">${title}</div>${lines}</div>`;
}
async function openGroupEditor(ds,groupId){
  let proposal=proposalForDate(ds);
  if(proposal.groups.length&&!proposal.saved){
    await savePlan(ds,proposal.groups);
    proposal=proposalForDate(ds);
  }
  const target=proposal.groups.find(g=>g.id===groupId)||proposal.groups.find(g=>groupCode(g.members)===String(groupId||'').replace('auto-',''));
  editingGroupId=target?.id||groupId;editingGroupDate=ds;
  $('groupDate').value=ds;
  openPage('groups');
  renderGroups();
  const id=target?.id||groupId;
  setTimeout(()=>{
    const card=[...document.querySelectorAll('#draftGroups .group-card')].find(el=>el.dataset.groupId===id);
    if(!card)return;
    card.classList.add('group-card-focus');
    card.scrollIntoView({behavior:'smooth',block:'center'});
    setTimeout(()=>card.classList.remove('group-card-focus'),2200);
  },80);
}
// DELLE_PRIVATE_START
const DELLE_PAIR=['igor','ludo'];
function isDelleViewer(){return DELLE_PAIR.includes(profileId);}
function isDelleLinkedUser(){return DELLE_PAIR.includes(linkedProfileId);}
function subscribeDellePrivate(){
  if(!isDelleLinkedUser()||delleUnsubscribe)return;
  delleTripsReady=false;delleTripsError='';
  try{
    delleUnsubscribe=onSnapshot(collection(db,'delleTrips'),snap=>{
      delleTrips=new Map(snap.docs.map(d=>[d.id,{...d.data(),date:d.data().date||d.id}]));
      delleTripsReady=true;delleTripsError='';
      if(activePage('tomorrow'))renderDellePrivate(nextCarpoolISO());
    },err=>{
      console.warn('Delle private',err);delleTripsReady=true;delleTripsError=friendlyError(err);
      if(activePage('tomorrow'))renderDellePrivate(nextCarpoolISO());
    });
  }catch(e){delleTripsReady=true;delleTripsError=friendlyError(e);}
}
function delleRotation(beforeDate=null){
  const rows=[...delleTrips.values()].filter(x=>DELLE_PAIR.includes(x.driver)&&(!beforeDate||x.date<beforeDate)).sort((a,b)=>a.date.localeCompare(b.date));
  const counts={igor:0,ludo:0};rows.forEach(x=>counts[x.driver]++);
  let suggested='igor';
  if(counts.igor<counts.ludo)suggested='igor';
  else if(counts.ludo<counts.igor)suggested='ludo';
  else if(rows.length)suggested=rows[rows.length-1].driver==='igor'?'ludo':'igor';
  return{counts,suggested,last:rows.length?rows[rows.length-1]:null};
}
function historicalDelleMainState(ds){
  const groups=tripGroupsForDate(ds);
  const ig=groups.filter(g=>(g.members||g.participants||[]).includes('igor'));
  const lu=groups.filter(g=>(g.members||g.participants||[]).includes('ludo'));
  const shared=ig.find(g=>(g.members||g.participants||[]).includes('ludo'));
  if(shared)return{kind:'same',group:shared,mainDriver:shared.driver||shared.driverId||null};
  if(ig.length&&lu.length)return{kind:'separate'};
  return{kind:'missing'};
}
function delleMainState(ds){
  const proposal=proposalForDate(ds),groups=proposal.groups||[];
  if(proposal.pending)return{kind:'pending',proposal};
  const ig=groups.find(g=>(g.members||g.participants||[]).includes('igor'));
  const lu=groups.find(g=>(g.members||g.participants||[]).includes('ludo'));
  if(!ig||!lu)return{kind:'missing',proposal};
  if(groupMembersKey(ig)!==groupMembersKey(lu))return{kind:'separate',proposal};
  const validated=validatedGroupForPlan(ds,ig),plannedDriver=ig.driver||ig.driverId||null;
  const validatedDriver=validated?.driver||validated?.driverId||null;
  const mainValidated=!!validated&&validatedDriver===plannedDriver;
  return{kind:'same',proposal,group:ig,validated,mainValidated,mainDriver:validatedDriver||plannedDriver};
}
function dellePrivateHeader(){return `<div class="proposal-head"><h3>Covoiturage jusqu’à Delle</h3><span class="small muted">🔒 Privé</span></div>`;}
function delleHistoryHtml(){
  if(!delleTripsReady)return '<details class="delle-history-shell"><summary>Historique</summary><div class="small muted delle-history-loading">Chargement…</div></details>';
  if(delleTripsError)return `<details class="delle-history-shell" open><summary>Historique</summary><div class="delle-warning">Historique indisponible : ${delleTripsError}</div></details>`;
  const rotation=delleRotation(),rows=[...delleTrips.values()].filter(x=>DELLE_PAIR.includes(x.driver)).sort((a,b)=>b.date.localeCompare(a.date));
  const list=rows.length?rows.slice(0,80).map(x=>{
    const st=historicalDelleMainState(x.date),forced=st.kind==='same'&&DELLE_PAIR.includes(st.mainDriver)?st.mainDriver:null;
    return `<div class="delle-history-row"><div class="delle-history-date"><strong>${fmtDate(x.date,{day:'2-digit',month:'2-digit',year:'numeric'})}</strong><span>${forced?'conducteur imposé par le groupe':'trajet privé'}</span></div><select class="input delle-history-select" data-date="${x.date}" ${forced?'disabled':''}><option value="igor" ${x.driver==='igor'?'selected':''}>Igor</option><option value="ludo" ${x.driver==='ludo'?'selected':''}>Ludo</option></select><button class="btn secondary smallbtn delle-history-save" data-date="${x.date}" ${forced?'disabled':''}>Modifier</button><button class="btn danger smallbtn delle-history-delete" data-date="${x.date}">Suppr.</button></div>`;
  }).join(''):'<div class="small muted">Aucun trajet enregistré.</div>';
  return `<details class="delle-history-shell"><summary>Historique · Igor ${rotation.counts.igor} / Ludo ${rotation.counts.ludo}</summary><div class="delle-history-body"><div class="delle-history-add"><div class="field"><label>Ajouter un ancien trajet</label><input id="delleHistoryDate" class="input" type="date" max="${todayISO()}"></div><div class="field"><label>Conducteur réel</label><select id="delleHistoryNewDriver" class="input"><option value="igor">Igor</option><option value="ludo">Ludo</option></select></div><button id="delleHistoryAdd" class="btn smallbtn" type="button">Ajouter</button></div><div id="delleHistoryState" class="small muted">Un trajet passé peut être ajouté si Igor et Ludo étaient dans le même groupe principal ce jour-là.</div><div class="delle-history-list">${list}</div></div></details>`;
}
function bindDelleHistoryActions(){
  $('delleHistoryAdd')?.addEventListener('click',async()=>{
    const ds=$('delleHistoryDate')?.value,driver=$('delleHistoryNewDriver')?.value,state=$('delleHistoryState');
    if(!ds){if(state)state.textContent='Choisis une date.';return;}
    try{await saveHistoricalDelleTrip(ds,driver);if(state)state.textContent='✓ Trajet ajouté / mis à jour.';}catch(e){if(state)state.textContent=friendlyError(e);}
  });
  qsa('.delle-history-save').forEach(btn=>btn.addEventListener('click',async()=>{
    const ds=btn.dataset.date,sel=document.querySelector(`.delle-history-select[data-date="${ds}"]`);btn.disabled=true;
    try{await saveHistoricalDelleTrip(ds,sel?.value);toast('✓ Historique modifié');}catch(e){alert(friendlyError(e));btn.disabled=false;}
  }));
  qsa('.delle-history-delete').forEach(btn=>btn.addEventListener('click',()=>deleteDelleTrip(btn.dataset.date)));
}
function renderDellePrivate(ds){
  const host=$('dellePrivate');if(!host)return;
  host.style.display='none';host.innerHTML='';
  if(!isDelleViewer())return;
  host.style.display='block';
  const history=delleHistoryHtml();
  const shell=(body='')=>`<div class="proposal-shell delle-proposal-shell">${dellePrivateHeader()}${body}${history}</div>`;
  if(delleTripsError){host.innerHTML=shell(`<div class="small muted">Données momentanément indisponibles.</div>`);bindDelleHistoryActions();return;}
  const both=isAvailable(getAvail(ds,'igor'))&&isAvailable(getAvail(ds,'ludo'));
  if(!both){host.innerHTML=shell(`<div class="small muted">Aucun trajet commun prévu.</div>`);bindDelleHistoryActions();return;}
  const state=delleMainState(ds);
  if(state.kind==='separate'){host.innerHTML=shell(`<div class="small muted">Igor et Ludo sont dans deux groupes différents.</div>`);bindDelleHistoryActions();return;}
  if(state.kind!=='same'){host.innerHTML=shell(`<div class="small muted">En attente de la répartition principale.</div>`);bindDelleHistoryActions();return;}

  const rotation=delleRotation(ds),existing=delleTrips.get(ds),mainDriver=state.mainDriver,forced=DELLE_PAIR.includes(mainDriver)?mainDriver:null;
  const delleCar=p=>hasCar(ds,p),carOwners=DELLE_PAIR.filter(delleCar);
  const suggestedDriver=forced||(delleCar(rotation.suggested)?rotation.suggested:(carOwners[0]||rotation.suggested));
  const selected=forced||(existing&&delleCar(existing.driver)?existing.driver:null)||suggestedDriver,ready=state.mainValidated&&carOwners.length>0;
  const mismatch=existing&&((forced&&existing.driver!==forced)||!delleCar(existing.driver));
  const validated=existing&&!mismatch;
  host.innerHTML=`<div class="proposal-shell delle-proposal-shell">
    ${dellePrivateHeader()}
    <div class="proposal-group-simple">
      <div class="proposal-main-line"><strong>Igor · Ludo</strong><span class="proposal-suggested">Suggéré : ${label(suggestedDriver)}</span></div>
      <div class="proposal-counter-line">Compteurs : Igor ${rotation.counts.igor} · Ludo ${rotation.counts.ludo}</div>
      <div class="proposal-driver-row"><label>Conducteur réel</label><select id="delleDriver" class="input" ${(forced||!ready||validated)?'disabled':''}>${DELLE_PAIR.map(p=>`<option value="${p}" ${selected===p?'selected':''} ${delleCar(p)?'':'disabled'}>${label(p)}${delleCar(p)?'':' · sans voiture'}</option>`).join('')}</select></div>
    </div>
    ${carOwners.length?'':'<div class="group-warning">Ni Igor ni Ludo n’a de voiture : pas de trajet jusqu’à Delle.</div>'}
    ${mismatch?'<div class="group-warning">Le conducteur doit être remis à jour.</div>':''}
    ${validated?`<div class="validated-summary"><div class="validated-title">✓ Trajet validé</div><div class="validated-line"><span>🚗 <strong>${label(existing.driver)}</strong></span></div></div>`:''}
    <div class="quick-actions"><button id="saveDelleTrip" class="btn" type="button" ${(!ready||validated)?'disabled':''}>${validated?'✓ Trajet validé':existing?'↻ Mettre à jour':'✓ Valider le trajet'}</button><button id="openDelleHistory" class="btn secondary" type="button">Historique</button></div>
    ${history}
  </div>`;

  $('saveDelleTrip')?.addEventListener('click',async()=>{const btn=$('saveDelleTrip');btn.disabled=true;try{await saveDelleTrip(ds,$('delleDriver').value);}catch(e){alert(friendlyError(e));btn.disabled=false;}});
  $('openDelleHistory')?.addEventListener('click',()=>{const details=host.querySelector('.delle-history-shell');if(details){details.open=!details.open;if(details.open)details.scrollIntoView({behavior:'smooth',block:'nearest'});}});
  $('delleDriver')?.addEventListener('change',()=>{const btn=$('saveDelleTrip');if(btn&&ready){btn.disabled=false;btn.textContent=existing?'↻ Mettre à jour':'✓ Valider le trajet';}});
  bindDelleHistoryActions();
}
async function writeDelleTrip(ds,driver,state,source){
  const mainDriver=state.mainDriver,forced=DELLE_PAIR.includes(mainDriver)?mainDriver:null;
  if(!DELLE_PAIR.includes(driver))throw new Error('Conducteur Delle invalide.');
  if(!hasCar(ds,driver))throw new Error(`${label(driver)} n’a pas de voiture ce jour-là : il ne peut pas conduire jusqu’à Delle.`);
  if(forced&&driver!==forced)throw new Error(`${label(forced)} doit conduire jusqu’à Delle car il conduit le groupe principal.`);
  const existing=delleTrips.get(ds),g=state.group;
  await setDoc(doc(db,'delleTrips',ds),{date:ds,destination:'Delle',members:DELLE_PAIR,driver,mainGroupId:g?.id||null,mainGroupMembers:canonical(g?.members||g?.participants||[]),mainDriver,privatePair:'igor_ludo',source,validatedAt:existing?.validatedAt||serverTimestamp(),updatedAt:serverTimestamp(),updatedBy:profileId},{merge:true});
}
async function saveDelleTrip(ds,driver){
  if(!isDelleViewer()||!isDelleLinkedUser())throw new Error('Accès réservé à Igor et Ludo.');
  const state=delleMainState(ds);if(state.kind!=='same'||!state.mainValidated)throw new Error('Valide d’abord le groupe principal.');
  await writeDelleTrip(ds,driver,state,IS_TEST?'test':'app');toast(`✓ Delle : ${label(driver)} conducteur`);
}
async function saveHistoricalDelleTrip(ds,driver){
  if(!isDelleViewer()||!isDelleLinkedUser())throw new Error('Accès réservé à Igor et Ludo.');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(ds)||ds>todayISO())throw new Error('Choisis une date passée ou aujourd’hui.');
  const state=historicalDelleMainState(ds);
  if(state.kind==='separate')throw new Error('Igor et Ludo étaient dans des groupes différents ce jour-là : aucun trajet Delle commun possible.');
  if(state.kind!=='same')throw new Error('Aucun groupe principal validé avec Igor et Ludo ensemble pour cette date.');
  await writeDelleTrip(ds,driver,state,IS_TEST?'test-history':'history');
}
async function deleteDelleTrip(ds){
  if(!isDelleViewer()||!isDelleLinkedUser())return;
  if(!confirm(`Supprimer le trajet privé jusqu’à Delle du ${fmtDate(ds)} ?`))return;
  try{await deleteDoc(doc(db,'delleTrips',ds));toast('Trajet Delle supprimé.');}catch(e){alert(friendlyError(e));}
}
// DELLE_PRIVATE_END

function imperativeNoticeHtml(proposal){
  const rejected=proposal.rejected||[],unknown=proposal.unknown||[];
  if(!rejected.length&&!unknown.length)return '';
  const inGroupRefusal=!!proposal.groupRejected?.length;
  const title=proposal.pending?'⏳ Répartition en attente':inGroupRefusal?'❌ Impératif incompatible':'⏱ Réponses aux impératifs';
  const pendingLines=unknown.map(x=>`<div>⏳ ${label(x.responder)} doit répondre à ${label(x.owner)} · ${timeLabel(x.time)}</div>`).join('');
  const rejectedLines=rejected.map(x=>`<div>❌ ${label(x.responder)} · ${timeLabel(x.time)} refusé</div>`).join('');
  // Une répartition manuelle n'est jamais recalculée automatiquement.
  const hint=proposal.pending&&!proposal.saved?'<div class="small">La proposition finale sera recalculée après les réponses.</div>':'';
  return `<div class="proposal-pending"><strong>${title}</strong>${pendingLines}${rejectedLines}${hint}</div>`;
}

function renderQuickProposal(ds){
  const box=$('quickProposal'); if(!box)return;
  if(!tripDaysReady){box.innerHTML='<div class="empty compact-empty">Calcul de la proposition…</div>';return;}
  const proposal=proposalForDate(ds),gs=proposal.groups,validated=tripGroupsForDate(ds);
  if(!gs.length&&!proposal.pending&&!proposal.unknown?.length&&!proposal.rejected?.length){box.innerHTML=validatedSummaryHTML(ds)||'<div class="empty compact-empty">Pas encore de groupe proposé.</div>';return;}
  const sameAsValidated=validated.length>0 && normalizedGroupSignature(gs)===normalizedGroupSignature(validated);
  const validationGate=tripValidationAvailability(ds);
  const groupHasRefusal=!!proposal.groupRejected?.length;
  const blockValidation=proposal.pending||groupHasRefusal||gs.some(g=>!hasCar(ds,g.driver));
  const groupsHtml=gs.length?gs.map((g,i)=>{
    const sug=driverSuggestion(ds,g.members,g.members.filter(p=>hasCar(ds,p))),suggested=sug.candidates.length>1?`Égalité : ${sug.candidates.map(label).join(' / ')}`:`Suggéré : ${label(sug.candidates[0])}`,vg=validatedGroupForPlan(ds,g),done=isPlannedGroupValidated(ds,g),action=done?'✓ Groupe validé':vg?'↻ Mettre à jour':'✓ Valider ce groupe';
    const thisGroupBlocked=unknownCompatibilities(ds,g.members).length>0||explicitIncompatibilities(ds,g.members).length>0||!hasCar(ds,g.driver);
    return `<div class="proposal-group-simple ${i?'with-separator':''}">
      <div class="proposal-main-line"><strong>${gs.length>1?`Groupe ${i+1} · `:''}${g.members.map(label).join(' · ')}</strong><span class="proposal-suggested">${suggested}</span></div>
      <div class="proposal-counter-line">Compteurs : ${canonical(g.members).map(p=>`${label(p)} ${sug.counts[p]}`).join(' · ')}</div>
      <div class="proposal-driver-row"><label>Conducteur réel</label><select class="quick-driver input" data-id="${g.id}" ${(proposal.pending&&!proposal.saved)||driverSelectLocked(ds,g)?'disabled':''}>${driverOptionsHtml(ds,g)}</select></div>
      ${driverChoiceOpen(ds)?'':`<div class="small muted">${driverLockMessage(ds)}</div>`}
      ${g.members.some(p=>hasCar(ds,p))?'':'<div class="group-warning">⚠️ Personne dans ce groupe n’a de voiture.</div>'}
      ${gs.length>1?`<div class="quick-group-actions"><button class="btn smallbtn quick-validate-one" data-id="${g.id}" ${(done||thisGroupBlocked||!validationGate.allowed)?'disabled':''}>${action}</button><button class="btn secondary smallbtn quick-modify-one" data-id="${g.id}" type="button">Modifier ce groupe</button></div>`:''}
    </div>`;
  }).join(''):'<div class="empty compact-empty">Aucun groupe confirmé pour l’instant.</div>';
  const pendingHtml=imperativeNoticeHtml(proposal);
  const proposalTitle=proposal.pending||proposal.unknown?.length?'Covoiturage provisoire':'Covoiturage proposé';
  const singlesLabel=proposal.pending?'Non placés pour l’instant':'Sans groupe';
  box.innerHTML=`<div class="proposal-shell ${sameAsValidated?'is-validated':''}"><div class="proposal-head"><h3>${proposalTitle}</h3>${proposal.saved?'<span class="small muted">modifié manuellement</span>':''}</div>${groupsHtml}${pendingHtml}${proposal.singles.length?`<div class="group-warning">${singlesLabel} : ${proposal.singles.map(label).join(', ')}</div>`:''}${validatedSummaryHTML(ds)}<div class="quick-actions"><button id="quickValidate" class="btn" ${(sameAsValidated||blockValidation||!validationGate.allowed)?'disabled':''}>${groupHasRefusal?'Impératif incompatible':proposal.pending?'En attente des réponses':sameAsValidated?'✓ Trajet validé':validated.length?'↻ Mettre à jour le trajet':`✓ Valider le${gs.length>1?'s':''} trajet${gs.length>1?'s':''}`}</button><button id="quickModify" class="btn secondary">Modifier</button></div>${!validationGate.allowed?`<div class="small muted">${validationGate.message}</div>`:''}${IS_TEST&&validated.length?'<button id="quickResetTest" class="test-reset-link" type="button">↺ Réinitialiser ce trajet TEST</button>':''}<div id="quickSaveState" class="small muted quick-save-state"></div></div>`;
  box.querySelectorAll('.quick-driver').forEach(sel=>sel.addEventListener('change',()=>{
    const current=proposalForDate(ds).groups.map(g=>({...g})); const target=current.find(g=>g.id===sel.dataset.id)||current.find(g=>groupCode(g.members)===sel.dataset.id.replace('auto-','')); if(!target)return; if(!canChangeDriver(ds,target,sel.value)){alert(driverLockMessage(ds));renderTomorrow();return;} target.driver=sel.value;
    const savePromise=savePlan(ds,current); const state=$('quickSaveState'); if(state)state.textContent='Enregistrement du conducteur…';
    savePromise.then(()=>{const st=$('quickSaveState');if(st)st.textContent='✓ Conducteur enregistré';}).catch(e=>alert(friendlyError(e)));
  }));
  box.querySelectorAll('.quick-validate-one').forEach(btn=>btn.addEventListener('click',async()=>{const current=proposalForDate(ds).groups.map(g=>({...g}));const target=current.find(g=>g.id===btn.dataset.id)||current.find(g=>groupCode(g.members)===btn.dataset.id.replace('auto-',''));if(!target)return;btn.disabled=true;btn.textContent='Enregistrement…';const state=$('quickSaveState');if(state)state.textContent='Validation de ce groupe…';try{await validateSingleGroupForDate(ds,target,current);renderTomorrow();}catch(e){alert(friendlyError(e));renderTomorrow();}}));
  box.querySelectorAll('.quick-modify-one').forEach(btn=>btn.addEventListener('click',async()=>{btn.disabled=true;const state=$('quickSaveState');if(state)state.textContent='Ouverture de ce groupe…';try{await openGroupEditor(ds,btn.dataset.id);}catch(e){btn.disabled=false;alert(friendlyError(e));}}));
  const validateBtn=$('quickValidate');if(validateBtn&&gs.length>1)validateBtn.style.display='none';if(validateBtn&&gs.length===1&&!sameAsValidated&&!blockValidation&&validationGate.allowed)validateBtn.addEventListener('click',async()=>{validateBtn.disabled=true;validateBtn.textContent='Enregistrement…';const state=$('quickSaveState');if(state)state.textContent='Validation du covoiturage…';try{await validateGroupsForDate(ds,proposalForDate(ds).groups);renderTomorrow();}catch(e){alert(friendlyError(e));renderTomorrow();}});
  const modifyBtn=$('quickModify');if(modifyBtn&&gs.length>1)modifyBtn.style.display='none';else if(modifyBtn)modifyBtn.addEventListener('click',async()=>{try{await openGroupEditor(ds,gs[0]?.id);}catch(e){alert(friendlyError(e));}});
  const resetBtn=$('quickResetTest');if(resetBtn)resetBtn.addEventListener('click',()=>resetTestTrip(ds));
}

async function validateGroupsForDate(ds,groups){
  const validationGate=tripValidationAvailability(ds);
  if(!validationGate.allowed)throw new Error(validationGate.message);
  if(!groups.length)return;const overlap=groupsHaveOverlap(groups);if(overlap){alert(`${label(overlap)} apparaît dans plusieurs groupes.`);return;}for(const g of groups){
    if(g.members.length<2||!g.members.includes(g.driver)){alert('Un groupe est invalide.');return;}
    if(!hasCar(ds,g.driver)){alert(`${label(g.driver)} n’a pas de voiture ce jour-là : choisis un autre conducteur.`);return;}
    if(!isPastDate(ds)){
      if(explicitIncompatibilities(ds,g.members).length){alert('Un groupe contient une incompatibilité horaire.');return;}
      if(unknownCompatibilities(ds,g.members).length){alert('Une ou plusieurs réponses aux impératifs sont encore attendues pour ce groupe.');return;}
    }
  }
  for(const g of groups)await assertLiveGroupStatus(ds,g.members,g.driver);
  const existing=tripDays.get(ds),same=existing?.groups?.length&&normalizedGroupSignature(existing.groups)===normalizedGroupSignature(groups);if(existing?.groups?.length&&!same&&!confirm(`Des trajets sont déjà validés pour ${fmtDate(ds)}. Les remplacer ?`))return;
  const normalized=groups.map(g=>({id:g.id||crypto.randomUUID(),members:canonical(g.members),driver:g.driver,source:IS_TEST?'test':'app'}));
  const tripRef=doc(db,'tripDays',ds),planRef=doc(db,'plans',ds);
  const expected=normalizedGroupSignature(existing?.groups||[]);
  const saved=await runTransaction(db,async tx=>{
    const snap=await tx.get(tripRef),day=snap.exists()?snap.data():{};
    const actual=normalizedGroupSignature(day.groups||[]),wanted=normalizedGroupSignature(normalized);
    if(actual!==expected&&actual!==wanted)throw new Error('Un autre utilisateur a modifié ce trajet. Actualise avant de valider.');
    const result=writeAuditedTrip(tx,tripRef,day,normalized,ds);
    tx.set(planRef,{date:ds,groups:normalized,validatedAt:serverTimestamp(),updatedAt:serverTimestamp(),updatedBy:profileId});
    return result;
  });
  tripDays.set(ds,saved);plans.set(ds,{date:ds,groups:normalized,updatedBy:profileId});
  refreshForData('tripDays');refreshForData('plans');scheduleQuotaBaselineRebuild(ds);toast('✓ Trajet enregistré');
}

async function resetTestTrip(ds){
  if(!IS_TEST||linkedProfileId!=='igor')return;
  const previousTrip=tripDays.get(ds),previousPlan=plans.get(ds);
  tripDays.delete(ds);plans.delete(ds);
  if(activePage('tomorrow'))renderTomorrow();if(activePage('groups')){renderGroups();renderValidatedInfo(ds);}if(activePage('history')){renderSummary();renderHistory();}
  toast('🧪 Trajet TEST réinitialisé · enregistrement…');
  try{
    await Promise.all([deleteDoc(doc(db,'tripDays',ds)),deleteDoc(doc(db,'plans',ds))]);
    scheduleQuotaBaselineRebuild(ds);toast('✓ Prêt pour un nouveau test');
  }catch(e){
    if(previousTrip)tripDays.set(ds,previousTrip);
    if(previousPlan)plans.set(ds,previousPlan);
    refreshForData('tripDays');refreshForData('plans');alert(friendlyError(e));
  }
}

function counterSnapshotAfterTrip(t){
  const target=canonical(t.participants).join('|'),counts=Object.fromEntries(canonical(t.participants).map(p=>[p,0])); flattenTrips().filter(x=>x.date<=t.date&&canonical(x.participants).join('|')===target).sort((a,b)=>a.date.localeCompare(b.date)).forEach(x=>{if(x.driver in counts)counts[x.driver]++;}); return counts;
}
function qualityChecks(){
  const issues=[]; tripDays.forEach((day,date)=>{const seen=new Set(),codes=new Set();for(const g of day.groups||[]){const m=canonical(g.members||g.participants||[]),driver=g.driver||g.driverId;if(m.length<2)issues.push(`${date} : groupe de moins de 2 personnes`);if(!driver||!m.includes(driver))issues.push(`${date} : conducteur absent du groupe ${groupCode(m)}`);const code=m.join('|');if(codes.has(code))issues.push(`${date} : groupe ${groupCode(m)} enregistré deux fois`);codes.add(code);for(const p of m){if(seen.has(p))issues.push(`${date} : ${label(p)} apparaît dans plusieurs groupes`);seen.add(p);const av=getAvail(date,p);if(av&&(av.status==='absent'||av.status==='alone'))issues.push(`${date} : ${label(p)} est dans un trajet mais son statut est « ${statusMeta(av).label} »`);}}});return [...new Set(issues)];
}
function renderQualityChecks(){const items=qualityChecks(),box=$('qualityBox'),list=$('qualityList');if(!items.length){box.className='notice oknotice';list.innerHTML='✅ Tout est OK.';}else{box.className='notice';list.innerHTML=items.slice(0,30).map(x=>`<div>• ${x}</div>`).join('')+(items.length>30?`<div>… et ${items.length-30} autre(s)</div>`:'');}}

function renderCalendarExceptions(){
  const box=$('calendarExceptions');if(!box)return;const xs=[...(calendarConfig?.exceptions||[])].sort((a,b)=>a.date.localeCompare(b.date));box.innerHTML=xs.length?xs.map((x,i)=>`<div class="calendar-item"><strong>${x.date}</strong><span class="pill ${x.type==='off'?'absent':'present'}">${x.type==='off'?'Non travaillé':'Travaillé'}</span><span class="grow small muted">${x.note||''}</span><button class="btn danger smallbtn remove-calendar" data-i="${i}">Suppr.</button></div>`).join(''):'<div class="small muted">Aucune exception entreprise.</div>';box.querySelectorAll('.remove-calendar').forEach(b=>b.addEventListener('click',()=>removeCalendarException(Number(b.dataset.i))));
}
async function addCalendarException(){const date=$('calendarDate').value;if(!date){alert('Choisis une date.');return;}const type=$('calendarType').value,note=$('calendarNote').value.trim(),xs=[...(calendarConfig?.exceptions||[])].filter(x=>x.date!==date);xs.push({date,type,note});await setDoc(doc(db,'config','calendar'),{exceptions:xs,updatedAt:serverTimestamp()},{merge:true});$('calendarNote').value='';toast('Exception calendrier ajoutée.');}
async function removeCalendarException(i){const xs=[...(calendarConfig?.exceptions||[])];xs.splice(i,1);await setDoc(doc(db,'config','calendar'),{exceptions:xs,updatedAt:serverTimestamp()},{merge:true});toast('Exception supprimée.');}

const SNAPSHOT_COLLECTIONS=['profiles','availability','legacyStatus','compatibilities','plans','tripDays','preferences'];
async function exportTestSnapshot(){
  if(linkedProfileId!=='igor')return;const data={schema:1,exportedAt:new Date().toISOString(),collections:{},calendar:calendarConfig||{exceptions:[]}};for(const name of SNAPSHOT_COLLECTIONS){const snap=await getDocs(collection(db,name));data.collections[name]=snap.docs.map(d=>({id:d.id,data:d.data()}));}downloadJson(data,`Covoiturage_TEST_snapshot_${todayISO()}.json`);toast('Copie TEST exportée.');
}
function downloadJson(data,name){const blob=new Blob([JSON.stringify(data,(k,v)=>v?.toDate?v.toDate().toISOString():v,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
async function importTestSnapshot(){
  if(!IS_TEST||linkedProfileId!=='igor')return;const f=$('testSnapshotFile').files?.[0];if(!f){alert('Choisis le fichier de copie TEST.');return;}const payload=JSON.parse(await f.text());if(!confirm('Remplacer les données métier de la base TEST par cette copie ?'))return;
  for(const name of SNAPSHOT_COLLECTIONS){const old=await getDocs(collection(db,name));for(let i=0;i<old.docs.length;i+=400){const b=writeBatch(db);old.docs.slice(i,i+400).forEach(d=>b.delete(d.ref));await b.commit();}const recs=payload.collections?.[name]||[];for(let i=0;i<recs.length;i+=400){const b=writeBatch(db);recs.slice(i,i+400).forEach(r=>b.set(doc(db,name,r.id),r.data));await b.commit();}}
  await setDoc(doc(db,'config','calendar'),payload.calendar||{exceptions:[]});
  await rebuildQuotaBaseline({publish:true});toast('Base TEST actualisée · historique optimisé recalculé.');
}
async function installPwa(){
  if(installPrompt){installPrompt.prompt();await installPrompt.userChoice;installPrompt=null;$('installBtn').style.display='none';return;}
  const isiOS=/iphone|ipad|ipod/i.test(navigator.userAgent);if(isiOS)alert('Sur iPhone/iPad : Safari → bouton Partager → Ajouter à l’écran d’accueil.');else alert('Utilise le menu du navigateur puis “Installer l’application” ou “Ajouter à l’écran d’accueil”.');
}

window.addEventListener('online',()=>showConnectionAlert(''));
window.addEventListener('offline',()=>showConnectionAlert('Hors connexion'));
window.addEventListener('beforeunload',()=>unsubscribers.forEach(f=>f()));

start();
