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
export function verifiedOutboundKey(key,expectedId,phone) {
 if(!key||key.fromMe!==true||key.id!==expectedId||!key.remoteJid)return null;
 for(const address of [key.remoteJid,key.remoteJidAlt]) {
  if(address==null)continue;
  const pn=/^(\d+)(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/.exec(String(address));
  if(pn ? pn[1]!==phone : !/^\d+(?::\d+)?@lid$/.test(String(address)))return null;
 }
 return key;
}
