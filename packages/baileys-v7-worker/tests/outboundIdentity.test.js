import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolveOutboundPhone,resolveOutboundRoute,verifiedOutboundKey} from '../src/outboundIdentity.js';
test('LID cannot silently become a phone; only resolved PN passes',async()=>{
 assert.equal(await resolveOutboundPhone('12345678901234@lid',async()=>null),null);
 assert.equal(await resolveOutboundPhone('12345678901234@lid',async()=> '201000000001@s.whatsapp.net'),'201000000001');
 assert.equal(await resolveOutboundPhone('01000000001',async()=>null),'201000000001');
 assert.equal(await resolveOutboundPhone('1234567890@g.us',async()=>null),null);
});
test('provider message id alone is insufficient; exact id, direction and destination required',()=>{
 const k={id:'expected',fromMe:true,remoteJid:'201000000001@s.whatsapp.net'};
 assert.equal(verifiedOutboundKey(k,'expected','201000000001'),k);
 assert.equal(verifiedOutboundKey({...k,remoteJid:'201000000002@s.whatsapp.net'},'expected','201000000001'),null);
 assert.equal(verifiedOutboundKey({...k,fromMe:false},'expected','201000000001'),null);
 assert.equal(verifiedOutboundKey(k,'wrong','201000000001'),null);
});

test('route uses verified LID but preserves PN for policy; conflicting or missing reverse identity fails closed',async()=>{
 const pn='201000000001@s.whatsapp.net', lid='12345678901234@lid';
 const mapping={getLIDForPN:async value=>value===pn?lid:null,getPNForLID:async value=>value===lid?pn:null};
 assert.deepEqual(await resolveOutboundRoute('201000000001',mapping),{phone:'201000000001',pn,jid:lid});
 assert.deepEqual(await resolveOutboundRoute(lid,mapping),{phone:'201000000001',pn,jid:lid});
 assert.deepEqual(await resolveOutboundRoute('201000000001',{getLIDForPN:async()=>null}),{phone:'201000000001',pn,jid:pn});
 assert.equal(await resolveOutboundRoute('201000000001',{...mapping,getPNForLID:async()=> '201000000002@s.whatsapp.net'}),null);
 assert.equal(await resolveOutboundRoute('201000000001',{...mapping,getPNForLID:async()=>null}),null);
 assert.equal(await resolveOutboundRoute('201000000001',{...mapping,getLIDForPN:async()=>{throw Error('mapping unavailable')}}),null);
 const key={fromMe:true,id:'exact',remoteJid:lid,remoteJidAlt:pn};
 assert.equal(verifiedOutboundKey(key,'exact','201000000001',lid),key);
 assert.equal(verifiedOutboundKey(key,'exact','201000000001'),null);
 assert.equal(verifiedOutboundKey({...key,remoteJid:'987654321@lid'},'exact','201000000001',lid),null);
});
