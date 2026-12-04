// Only verified phone numbers may enter the existing privacy/transport gate.
export async function resolveOutboundPhone(value,resolveLid) {
 const raw=String(value||'').trim();
 if (/^[0-9]+@lid$/.test(raw)) {
  try {const mapped=await resolveLid(raw);return /^([1-9][0-9]{7,14})(?::[0-9]+)?@s\.whatsapp\.net$/.exec(String(mapped||''))?.[1]||null;} catch{return null;}
 }
 if(!/^\+?[0-9][0-9 ()-]*$/.test(raw))return null;
 let digits=raw.replace(/\D/g,'');
 if(digits.length===11&&digits.startsWith('01'))digits='2'+digits;
 return /^[1-9][0-9]{7,14}$/.test(digits)?digits:null;
}
// Resolve the wire address with the socket's own identity store. The phone
// remains the privacy and billing identity. Never guess an opaque LID or
// accept a reverse mapping to a different phone.
function lidAddress(value) {
 const match=/^(\d+)(?::\d+)?@lid$/.exec(String(value||''));
 return match?match[1]+'@lid':null;
}
function phoneAddress(value) {
 return /^([1-9]\d{7,14})(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/.exec(String(value||''))?.[1]||null;
}
export async function resolveOutboundRoute(value,mapping) {
 const raw=String(value||'').trim();
 const phone=await resolveOutboundPhone(raw,lid=>mapping?.getPNForLID?.(lid));
 if(!phone)return null;
 const pn=phone+'@s.whatsapp.net';
 const supplied=lidAddress(raw);
 if(supplied)return {phone,pn,jid:supplied};
 if(typeof mapping?.getLIDForPN!=='function')return {phone,pn,jid:pn};
 try {
  const candidate=await mapping.getLIDForPN(pn);
  if(candidate==null)return {phone,pn,jid:pn};
  const lid=lidAddress(candidate);
  if(!lid||phoneAddress(await mapping.getPNForLID(lid))!==phone)return null;
  return {phone,pn,jid:lid};
 } catch{return null;}
}
export function verifiedOutboundKey(key,expectedId,phone,verifiedJid=phone+'@s.whatsapp.net') {
 if(!key||key.fromMe!==true||key.id!==expectedId||!key.remoteJid)return null;
 for(const address of [key.remoteJid,key.remoteJidAlt]) {
  if(address==null)continue;
  const pn=/^(\d+)(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/.exec(String(address));
  if(pn ? pn[1]!==phone : !lidAddress(verifiedJid)||lidAddress(address)!==lidAddress(verifiedJid))return null;
 }
 return key;
}
