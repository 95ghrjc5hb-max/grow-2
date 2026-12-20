const SB_URL="https://osauxwvzkinjaadpqgre.supabase.co";
const SB_KEY="sb_publishable_KEKFu0ltlIGA9s-d7lMczQ_t4_HB_im";
const API_URL="https://api.growcorebot.com";
let rtChan=null,rtClient=null,rtTimer=null;
function closeRt(){
  if(rtTimer){clearTimeout(rtTimer);rtTimer=null;}
  if(rtClient&&rtChan){rtClient.removeChannel(rtChan);}
  rtChan=null;rtClient=null;
}
function touchRt(){
  if(rtTimer)clearTimeout(rtTimer);
  rtTimer=setTimeout(closeRt,600000);
}


function getSid(){
  try{
    let s=localStorage.getItem("grow_ai_sid");
    if(!s){s="shop_"+Date.now()+"_"+Math.random().toString(36).slice(2,10);localStorage.setItem("grow_ai_sid",s);}
    return s;
  }catch{return "shop_"+Date.now();}
}

function subAgent(id){
  const sb=window.supabase;
  if(!sb||!id)return;
  if(rtChan){touchRt();return;}
  rtClient=sb.createClient(SB_URL,SB_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
  rtChan=rtClient.channel("storefront_"+id).on("postgres_changes",{event:"INSERT",schema:"public",table:"messages",filter:"conversation_id=eq."+id},(p)=>{
    const m=p.new;
    if(!m||m.sender!=="agent")return;
    touchRt();
    const b=document.getElementById("grow-ai-body");
    if(!b)return;
    const d=document.createElement("div");
    d.className="grow-ai-message grow-ai-bot-message";
    d.textContent=m.content||"";
    b.appendChild(d);
    b.scrollTop=b.scrollHeight;
  }).subscribe();
  touchRt();
}


function initGrowWidget(){
  if(document.getElementById("grow-ai-bubble"))return;
  const sid=getSid();
  let imgB64=null,audB64=null,rec=null,chunks=[],recording=false;

  const bubble=document.createElement("div");
  bubble.id="grow-ai-bubble";
  bubble.innerHTML='<svg viewBox="0 0 24 24"><path fill="white" d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/></svg>';

  const win=document.createElement("div");
  win.id="grow-ai-window";
  win.innerHTML=`<div id="grow-ai-header"><span>Grow AI Assistant</span><span id="grow-close-btn"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></span></div><div id="grow-ai-body"><div class="grow-ai-message grow-ai-bot-message">Welcome to our store! How can I assist your shopping today?</div></div><div id="grow-ai-footer-container"><div id="grow-preview-area"><span id="grow-preview-content"></span><span id="grow-remove-attachment">&times;</span></div><div id="grow-ai-footer"><input type="file" id="grow-file-input" accept="image/*" style="display:none"/><button type="button" class="grow-icon-btn" id="grow-attach-btn" title="Attach Image"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg></button><button type="button" class="grow-icon-btn" id="grow-mic-btn" title="Record Voice"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg></button><input type="text" id="grow-text-input" placeholder="Ask something..."/><button type="button" id="grow-send-btn"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg></button></div></div>`;

  document.body.appendChild(bubble);
  document.body.appendChild(win);

  const inp=document.getElementById("grow-text-input");
  const body=document.getElementById("grow-ai-body");
  const fileInp=document.getElementById("grow-file-input");
  const micBtn=document.getElementById("grow-mic-btn");
  const prevArea=document.getElementById("grow-preview-area");
  const prevBox=document.getElementById("grow-preview-content");

  bubble.addEventListener("click",()=>{win.style.display=win.style.display==="flex"?"none":"flex";});
  document.getElementById("grow-close-btn").addEventListener("click",()=>{win.style.display="none";});
  document.getElementById("grow-attach-btn").addEventListener("click",()=>fileInp.click());

  fileInp.addEventListener("change",(e)=>{
    const f=e.target.files[0];
    if(f){
      const r=new FileReader();
      r.onload=(ev)=>{
        imgB64=ev.target.result;audB64=null;
        prevBox.innerHTML="";
        const im=document.createElement("img");im.src=imgB64;
        const sp=document.createElement("span");sp.textContent=" Image attached";
        prevBox.append(im,sp);
        prevArea.style.display="flex";
      };
      r.readAsDataURL(f);
    }
    fileInp.value="";
  });

  micBtn.addEventListener("click",async()=>{
    if(recording&&rec){rec.stop();recording=false;micBtn.classList.remove("recording");return;}
    try{
      const st=await navigator.mediaDevices.getUserMedia({audio:true});
      rec=new MediaRecorder(st);chunks=[];
      rec.addEventListener("dataavailable",(ev)=>chunks.push(ev.data));
      rec.addEventListener("stop",()=>{
        const r=new FileReader();
        r.onloadend=()=>{
          audB64=r.result;imgB64=null;
          prevBox.innerHTML="";
          const sp=document.createElement("span");sp.style.fontWeight="bold";sp.textContent="Voice message recorded";
          prevBox.appendChild(sp);
          prevArea.style.display="flex";
        };
        r.readAsDataURL(new Blob(chunks,{type:"audio/webm"}));
        st.getTracks().forEach((t)=>t.stop());
      });
      rec.start();recording=true;micBtn.classList.add("recording");
    }catch{alert("Microphone access is required to send voice messages.");}
  });

  document.getElementById("grow-remove-attachment").addEventListener("click",()=>{imgB64=null;audB64=null;prevArea.style.display="none";});

  const send=async()=>{
    const txt=inp.value.trim();
    if(!txt&&!imgB64&&!audB64)return;
    const im=imgB64,au=audB64;
    inp.value="";imgB64=null;audB64=null;prevArea.style.display="none";

    const uDiv=document.createElement("div");
    uDiv.className="grow-ai-message grow-ai-user-message";
    if(txt){const t=document.createElement("div");t.textContent=txt;uDiv.appendChild(t);}
    if(im){const el=document.createElement("img");el.src=im;el.style.cssText="max-height:100px;border-radius:8px;margin-top:5px;display:block;";uDiv.appendChild(el);}
    if(au){const el=document.createElement("audio");el.controls=true;el.src=au;el.style.cssText="max-width:180px;margin-top:5px;display:block;";uDiv.appendChild(el);}
    body.appendChild(uDiv);body.scrollTop=body.scrollHeight;

    const ld=document.createElement("div");
    ld.className="grow-ai-message grow-ai-bot-message";
    ld.textContent="Typing...";
    body.appendChild(ld);body.scrollTop=body.scrollHeight;

    const shop=(window.Shopify&&window.Shopify.shop)||window.location.hostname;
    try{
      const res=await fetch(API_URL+"/api/shopify/chat",{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({message:txt,shop,session_id:sid,image:im,audio:au})
      });
      if(!res.ok)throw new Error(res.status);
           const d=await res.json();
      if(d.conversation_id&&(d.realtime_enabled||d.handover))subAgent(d.conversation_id);
      if(body.contains(ld))body.removeChild(ld);
      if(d.reply){
        const bDiv=document.createElement("div");
        bDiv.className="grow-ai-message grow-ai-bot-message";
        bDiv.textContent=d.reply;
        const imgs=Array.isArray(d.imageUrls)&&d.imageUrls.length?d.imageUrls:d.image_url?[d.image_url]:[];
        imgs.forEach((u)=>{const el=document.createElement("img");el.src=u;el.style.cssText="max-height:120px;border-radius:8px;margin-top:8px;display:block;";bDiv.appendChild(el);});
        body.appendChild(bDiv);body.scrollTop=body.scrollHeight;
      }
    }catch{
      if(body.contains(ld))body.removeChild(ld);
      const eDiv=document.createElement("div");
      eDiv.className="grow-ai-message grow-ai-bot-message";
      eDiv.style.color="red";eDiv.textContent="Network error. Please try again later.";
      body.appendChild(eDiv);body.scrollTop=body.scrollHeight;
    }
  };

  document.getElementById("grow-send-btn").addEventListener("click",send);
  inp.addEventListener("keydown",(e)=>{if(e.key==="Enter")send();});
}

if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",initGrowWidget);}else{initGrowWidget();}
