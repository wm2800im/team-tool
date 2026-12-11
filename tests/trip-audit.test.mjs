import test from 'node:test';
import assert from 'node:assert/strict';
import {auditChange,auditEntries,makeArchiveBaseline,applyArchiveBaseline,splitBaselineParts,combineBaselineParts} from '../quota-core.mjs';
const a={id:'a',members:['igor','ludo'],driver:'igor'},b={...a,driver:'ludo'},c={id:'c',members:['etienne','stephane'],driver:'etienne'};
test('validation, correction, deuxième groupe, suppression et absence de doublon',()=>{
 assert.equal(auditChange({},[a],'ludo',10).kind,'validated');
 const edit=auditChange({groups:[a,c]},[b,c],'igor',20);
 assert.equal(edit.kind,'modified');assert.equal(edit.actor,'igor');assert.deepEqual(edit.before,[{members:['igor','ludo'],driver:'igor'}]);assert.equal(edit.after[0].driver,'ludo');
 assert.equal(auditChange({groups:[a]},[a,c],'igor',30).kind,'validated');
 assert.equal(auditChange({groups:[a]},[],'igor',40).kind,'deleted');
 assert.equal(auditChange({groups:[a]},[{...a,id:'new',members:['ludo','igor']}],'igor',50),null);
});
test('historique sans invention et horodatage serveur prioritaire',()=>{
 const old=auditEntries({groups:[a],updatedBy:'ludo',updatedAt:{seconds:100,nanoseconds:0}})[0];
 assert.equal(old.kind,'legacy');assert.equal(old.actor,'ludo');assert.equal(old.atMs,100000);
 assert.equal(auditEntries({groups:[a]})[0].actor,null);
 assert.equal(auditEntries({groups:[a]})[0].atMs,null);
 assert.equal(auditEntries({tripAudit:{x:{kind:'validated',actor:'igor',atMs:10,at:{seconds:200,nanoseconds:0},after:[a]}}})[0].atMs,200000);
});
test('archive conserve les anciennes métadonnées et les suppressions',()=>{
 const cutoff='2026-12-01',maps={tripDays:new Map(),availability:new Map(),legacyStatus:new Map(),plans:new Map()};
 const raw=makeArchiveBaseline({liveStart:cutoff,tripDaysDocs:[{id:'2026-11-10',data:{groups:[a],updatedBy:'igor',updatedAt:{seconds:100}}},{id:'2026-11-11',data:{groups:[],tripAudit:{x:{kind:'deleted',actor:'ludo',at:{seconds:200},before:[a],after:[]}}}}]});
 applyArchiveBaseline(combineBaselineParts(splitBaselineParts(raw),cutoff),maps);
 assert.equal(auditEntries(maps.tripDays.get('2026-11-10'))[0].actor,'igor');
 assert.equal(auditEntries(maps.tripDays.get('2026-11-11'))[0].kind,'deleted');
 assert.deepEqual(maps.tripDays.get('2026-11-11').groups,[]);
});
