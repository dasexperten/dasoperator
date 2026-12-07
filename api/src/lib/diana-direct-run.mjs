// Orchestrates one signal in memory. Do not return messages or decisions from
// a Workflow step: Cloudflare persists step results. Only status and IDs leave.
import {requisitesQuestion} from './diana-requisites-question.mjs';
// Owner 2026-12-07, word for word.
export const PAYOUT_RECEIVED_TEXT='Спасибо, реквизиты получили, переведём в ближайшее время.';
export async function runDirect({event,readOriginal,decide,handoffPayout,deliver,deliverCards,deliverInfo,saveProof,acknowledge,pendingAmount,markFee,agreedExtra,markLead}) {
  const source=await readOriginal({conversationId:event.cid,messageId:event.message_id});
  if(source.status!=='ready')return {status:'superseded'};
  // Owner 2026-11-13 (lona.lnk): an extra amount the Owner agreed to in the chat gets its button
  // before Diana answers. Silent, never a transfer; a failure never blocks her reply.
  if(!event.dryRun&&typeof agreedExtra==='function'){try{await agreedExtra(source);}catch{}}
  const decision=await decide(source);
  if(decision.action==='payout' && !event.dryRun && typeof handoffPayout==='function') {
    // This callback only prepares an Owner-approval row. Never submit a transfer,
    // send a confirmation or mark the incoming message as answered here.
    const handoff=await handoffPayout({event,source});
    if(handoff?.status==='registered') {
      if(typeof handoff.payout_id!=='string'||!handoff.payout_id||!Number.isSafeInteger(handoff.amount_minor)||handoff.amount_minor<=0)
        throw Error('direct_payout_receipt_invalid');
      // Owner 2026-12-07 (zarifzode__o5 waited a night in silence): the moment the button stands, Diana
      // tells her the details are received. Never a claim of payment; the paid notice follows separately.
      if(event.dryRun||!decision.recipientId)return {status:'prepared',reason:'payout_awaiting_owner',payout_id:handoff.payout_id,amount_minor:handoff.amount_minor};
      const thanked=await deliver({conversationId:event.cid,messageId:event.message_id,recipientId:decision.recipientId,text:PAYOUT_RECEIVED_TEXT});
      if(thanked.status==='preview')return {status:'preview',payout_id:handoff.payout_id};
      if(thanked.status!=='verified')return {status:'pending',reason:'delivery_'+thanked.status,payout_id:handoff.payout_id};
      await saveProof({event_id:event.event_id,cid:event.cid,message_id:event.message_id,verified:true,proof:'Original Meta outgoing receipt read back',outgoing_id:thanked.outgoingId,executor:'diana_direct_workflow',core:decision.receipt?.core??null,payout_id:handoff.payout_id});
      const acknowledged=await acknowledge(event);
      return acknowledged?{status:'complete',reason:'payout_awaiting_owner_thanked',core:decision.receipt?.core??null,payout_id:handoff.payout_id,amount_minor:handoff.amount_minor,outgoing_id:thanked.outgoingId}:{status:'pending',reason:'newer_event_preserved',payout_id:handoff.payout_id};
    }
    if(handoff?.status==='registered_without_amount') {
      // Owner 11.11.2026: the button already stands; one simple question asks for the amount.
      if(typeof handoff.payout_id!=='string'||!handoff.payout_id)throw Error('direct_payout_receipt_invalid');
      if(!decision.amountQuestion||!decision.recipientId)return {status:'pending',reason:'payout_amount_question_missing',payout_id:handoff.payout_id};
      const asked=await deliver({conversationId:event.cid,messageId:event.message_id,recipientId:decision.recipientId,text:decision.amountQuestion});
      if(asked.status==='preview')return {status:'preview',payout_id:handoff.payout_id};
      if(asked.status!=='verified')return {status:'pending',reason:'delivery_'+asked.status,payout_id:handoff.payout_id};
      await saveProof({event_id:event.event_id,cid:event.cid,message_id:event.message_id,verified:true,proof:'Original Meta outgoing receipt read back',outgoing_id:asked.outgoingId,executor:'diana_direct_workflow',core:decision.receipt?.core??null,payout_id:handoff.payout_id});
      const acknowledged=await acknowledge(event);
      return acknowledged?{status:'complete',reason:'payout_button_amount_asked',core:decision.receipt?.core??null,payout_id:handoff.payout_id,outgoing_id:asked.outgoingId}:{status:'pending',reason:'newer_event_preserved'};
    }
    if(handoff?.status==='amount_needed') {
      // Owner 2026-11-12: no 0.01 ₽ button. One simple question asks the amount; her answer makes the button.
      if(!decision.amountQuestion||!decision.recipientId)return {status:'pending',reason:'payout_amount_question_missing'};
      const asked=await deliver({conversationId:event.cid,messageId:event.message_id,recipientId:decision.recipientId,text:decision.amountQuestion});
      if(asked.status==='preview')return {status:'preview'};
      if(asked.status!=='verified')return {status:'pending',reason:'delivery_'+asked.status};
      await saveProof({event_id:event.event_id,cid:event.cid,message_id:event.message_id,verified:true,proof:'Original Meta outgoing receipt read back',outgoing_id:asked.outgoingId,executor:'diana_direct_workflow',core:decision.receipt?.core??null});
      const acknowledged=await acknowledge(event);
      return acknowledged?{status:'complete',reason:'payout_amount_asked',core:decision.receipt?.core??null,outgoing_id:asked.outgoingId}:{status:'pending',reason:'newer_event_preserved'};
    }
    if(handoff?.status==='incomplete') {
      // Owner 2026-11-13: never silent. Ask for exactly the missing detail; her answer makes the button.
      const text=requisitesQuestion(handoff);
      if(!text||!decision.recipientId)return {status:'pending',reason:'payout_missing_fields'};
      const asked=await deliver({conversationId:event.cid,messageId:event.message_id,recipientId:decision.recipientId,text});
      if(asked.status==='preview')return {status:'preview'};
      if(asked.status!=='verified')return {status:'pending',reason:'delivery_'+asked.status};
      await saveProof({event_id:event.event_id,cid:event.cid,message_id:event.message_id,verified:true,proof:'Original Meta outgoing receipt read back',outgoing_id:asked.outgoingId,executor:'diana_direct_workflow',core:decision.receipt?.core??null});
      const acknowledged=await acknowledge(event);
      return acknowledged?{status:'complete',reason:'payout_details_asked',core:decision.receipt?.core??null,outgoing_id:asked.outgoingId}:{status:'pending',reason:'newer_event_preserved'};
    }
    // The exact stop reason is kept, so the payout watch can retry and name it (Owner 2026-11-14).
    return {status:'pending',reason:String(handoff?.reason??'').startsWith('payout_')?handoff.reason:'payout_verification_pending'};
  }
  // Owner 11.11.2026: a button waiting for its amount is filled the moment the
  // creator writes it, before Diana's ordinary reply. Silent; never a transfer.
  let backed=null;
  if(decision.action==='reply'&&!event.dryRun&&typeof handoffPayout==='function'&&typeof pendingAmount==='function'&&await pendingAmount(source)){
    try{const h=await handoffPayout({event,source});backed=['registered','registered_without_amount'].includes(h?.status);}catch{backed=false;}
  }
  // Owner 2026-11-11: Diana never says the details are received or the transfer is being
  // prepared while no button stands. The chat stays visible instead of a false promise.
  if(decision.action==='reply'&&backed===false&&/реквизит\S*\s+получ|оформ\S*\s+перевод|переводим|перевед[её]м/i.test(String(decision.reply??'')))
    return {status:'pending',reason:'unbacked_payment_claim'};
  // Owner 2026-11-15: a short lead-in line and Otto's approved TERMO 39° infographic instead of dry text.
  if(decision.action==='info'&&!event.dryRun&&typeof deliverInfo==='function'){
    const sent=await deliverInfo({conversationId:event.cid,messageId:event.message_id,recipientId:decision.recipientId,text:decision.reply});
    if(sent.status!=='verified')return {status:'pending',reason:'delivery_'+sent.status};
    await saveProof({event_id:event.event_id,cid:event.cid,message_id:event.message_id,verified:true,proof:'Original Meta outgoing receipt read back',outgoing_id:sent.outgoingId,executor:'diana_direct_workflow',infographic:true});
    const acknowledged=await acknowledge(event);
    return acknowledged?{status:'complete',reason:'termo_infographic_sent',outgoing_id:sent.outgoingId}:{status:'pending',reason:'newer_event_preserved'};
  }
  // Owner 2026-11-12 (argnvd): the approved scenario set, word for word, never an invented idea.
  if(decision.action==='cards'&&!event.dryRun&&typeof deliverCards==='function'){
    const sent=await deliverCards({conversationId:event.cid,messageId:event.message_id,recipientId:decision.recipientId,...(Array.isArray(decision.lines)?{lines:decision.lines}:{})});
    if(sent.status!=='verified')return {status:'pending',reason:'delivery_'+sent.status};
    await saveProof({event_id:event.event_id,cid:event.cid,message_id:event.message_id,verified:true,proof:'Original Meta outgoing receipt read back',outgoing_id:sent.outgoingId,executor:'diana_direct_workflow',cards:true});
    const acknowledged=await acknowledge(event);
    return acknowledged?{status:'complete',reason:'scenario_cards_sent',outgoing_id:sent.outgoingId}:{status:'pending',reason:'newer_event_preserved'};
  }
  // 2026-11-12: «спасибо», «ок», ❤️ — nothing to answer. The event is closed, not parked.
  if(decision.action==='none'&&!event.dryRun){await saveProof({event_id:event.event_id,cid:event.cid,message_id:event.message_id,verified:true,proof:'Original Meta message read; it needs no answer',executor:'diana_direct_workflow'});const acknowledged=await acknowledge(event);return acknowledged?{status:'complete',reason:'no_reply_needed'}:{status:'pending',reason:'newer_event_preserved'};}
  // Owner 2026-11-18 (K8): one holding line while the Owner decides a paid creator's money question; the event stays for him.
  if(decision.holding&&decision.recipientId){const held=await deliver({conversationId:event.cid,messageId:event.message_id,recipientId:decision.recipientId,text:decision.holding});return {status:'pending',reason:decision.reason,holding:held.status,core:decision.receipt?.core??null};}
  if(decision.action!=='reply')return {status:'pending',reason:decision.reason,...(event.dryRun?{images_read:Number(decision.receipt?.images_read??0),images_uncertain:Number(decision.receipt?.images_uncertain??0),images_unavailable:Number(decision.receipt?.images_unavailable??0),image_diagnostics:decision.receipt?.image_diagnostics??null}:{}),image_trace:decision.receipt?.image_trace??[]};
  const delivery=await deliver({conversationId:event.cid,messageId:event.message_id,recipientId:decision.recipientId,text:decision.reply});
  if(delivery.status==='preview')return {status:'preview',core:decision.receipt?.core??null,images_read:Number(decision.receipt?.images_read??0),images_uncertain:Number(decision.receipt?.images_uncertain??0),images_unavailable:Number(decision.receipt?.images_unavailable??0),image_diagnostics:decision.receipt?.image_diagnostics??null};
  if(delivery.status!=='verified')return {status:'pending',reason:'delivery_'+delivery.status};
  const proof={event_id:event.event_id,cid:event.cid,message_id:event.message_id,verified:true,proof:'Original Meta outgoing receipt read back',outgoing_id:delivery.outgoingId,executor:'diana_direct_workflow',core:decision.receipt?.core??null};
  await saveProof(proof);
  // Owner 2026-11-12: a creator who asked for money gets the warm barter-only close and the status fee.
  if(decision.fee&&typeof markFee==='function')await markFee(source).catch(()=>null);
  // Owner 2026-11-13: a blogger who answered without refusing is a lead and appears on the UGC page at once.
  else if(!event.dryRun&&typeof markLead==='function')await markLead(source).catch(()=>null);
  const acknowledged=await acknowledge(event);
  return acknowledged?{status:'complete',...(decision.fee?{reason:'fee_closed'}:{}),core:decision.receipt?.core??null,outgoing_id:delivery.outgoingId,image_trace:decision.receipt?.image_trace??[]}:{status:'pending',reason:'newer_event_preserved'};
}

