import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolveOutboundPhone,verifiedOutboundKey} from '../src/outboundIdentity.js';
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
