import type {Env} from '../types';
import {sendOwnerTelegram} from './owner-telegram';

// Owner 2026-12-07: a chat Instagram no longer lets Diana answer (more than 24 hours
// after the blogger's last message) must never wait in silence. Meta allows a reply
// typed by a person for 7 days, so Diana tells the Owner once per message, with the
// last day by which it can still be answered by hand. Replaces the 2026-11-11
// "no Telegram for parked chats" rule for this one case only.
const SEVEN_DAYS=7*86_400_000;
const MARK='diana_hand_reply_alert:';

export function handReplyText(rows:{handle:string;at:number}[]):string{
 const fmt=(ms:number)=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Yerevan',day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'}).format(new Date(ms));
 const lines=rows.map(r=>`@${r.handle} — ответить до ${fmt(r.at+SEVEN_DAYS)}`);
 return ['Эти блогеры ждут ответа больше суток. Instagram уже не принимает мой автоматический ответ, ответить можно только вручную в Direct:',...lines].join('\n');
}

export async function alertHandReplies(env:Env,pending:any[],now=Date.now()):Promise<number>{
 const due:{event_id:string;handle:string;at:number}[]=[];
 for(const item of pending){
  if(typeof item?.message_id!=='string'||item.event_id!=='message:'+item.message_id)continue;
  const at=Date.parse(String(item.at??''));
  const handle=String(item.handle??'').replace(/^@/,'');
  if(!Number.isFinite(at)||now-at>=SEVEN_DAYS||!/^[A-Za-z0-9_.]{1,40}$/.test(handle))continue;
  const row=await env.DB.prepare('SELECT value FROM crm_sync_state WHERE key=?1').bind('diana_direct_event:'+item.event_id).first<{value:string}>();
  let state:any=null;try{state=row?JSON.parse(row.value):null;}catch{continue;}
  if(state?.status!=='needs_review'||!String(state.reason??'').endsWith('_outside_window'))continue;
  if(await env.DB.prepare('SELECT 1 AS x FROM crm_sync_state WHERE key=?1').bind(MARK+item.event_id).first())continue;
  due.push({event_id:item.event_id,handle,at});
 }
 if(!due.length)return 0;
 if(!await sendOwnerTelegram(env,handReplyText(due),'diana-helios'))return 0;
 for(const d of due)await env.DB.prepare('INSERT OR IGNORE INTO crm_sync_state(key,value,updated_at) VALUES(?1,?2,?3)')
  .bind(MARK+d.event_id,JSON.stringify({told_at:now,handle:d.handle}),now).run();
 return due.length;
}
