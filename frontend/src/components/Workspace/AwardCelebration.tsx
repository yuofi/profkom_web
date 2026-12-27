import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import type { Collection } from "../../utils/api/collection.api";
import { profileFeaturesApi } from "../../utils/api/profileFeatures.api";
import { prizes, unseen, type Prize } from "./celebrationQueue";
import { Glyph } from "./WorkspaceUI";
import type { IconName } from "../icons";
import s from "./AwardCelebration.module.css";

function fireworks(canvas: HTMLCanvasElement) {
  const ctx=canvas.getContext("2d");
  if (!ctx || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const scale=Math.min(devicePixelRatio,2);
  const width=canvas.clientWidth, height=canvas.clientHeight;
  canvas.width=width*scale;
  canvas.height=height*scale;
  ctx.scale(scale,scale);
  const colors=["#ffe274","#9af2d4","#d4b8ff","#ff9988","#8cd6ff"];
  const sparks=Array.from({length:9},(_,i)=> {
    const x=width*(i%2 ? .72+Math.random()*.22 : .06+Math.random()*.22);
    const y=height*(.13+((i*3)%7)*.105);
    return Array.from({length:56},(_,j)=>{
      const angle=Math.PI*2*j/56;
      const r=Math.min(width*.33,210)*(.32+Math.random()*.68);
      return {x,y,dx:r*Math.cos(angle),dy:r*Math.sin(angle),delay:i*235,
        life:850+Math.random()*630,color:j%5 ? colors[i%colors.length] : "#fff8d8"};
    });
  }).flat();
  const start=performance.now();
  let frame=0;
  const draw=(now:number)=>{
    ctx.clearRect(0,0,width,height);
    for(const spark of sparks) {
      const t=(now-start-spark.delay)/spark.life;
      if(t<0 || t>=1) continue;
      const {x,y,dx,dy,color}=spark;
      const distance=1-(1-t)**3;
      const trail=1-(1-Math.max(0,t-.052))**3;
      ctx.globalAlpha=1-t*t;
      ctx.lineWidth=2.7-t*1.6;
      ctx.strokeStyle=color;
      ctx.beginPath();
      ctx.moveTo(x+dx*trail,y+dy*trail+105*(t-.052)**2);
      ctx.lineTo(x+dx*distance,y+dy*distance+105*t*t);
      ctx.stroke();
    }
    if(now-start<3500) frame=requestAnimationFrame(draw);
  };
  frame=requestAnimationFrame(draw);
  return ()=>cancelAnimationFrame(frame);
}

function Celebration({prize, more, close}:{prize:Prize; more:boolean; close:()=>void}) {
  const ref=useRef<HTMLDialogElement>(null);
  const canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    const stop=fireworks(canvas.current!);
    return ()=>{stop?.();dialog.close()};
  },[]);
  return createPortal(<dialog className={s.show} ref={ref} aria-labelledby="award-name"
    onCancel={event=>{event.preventDefault();close()}}>
    <canvas aria-hidden="true" ref={canvas}/>
    <div className={s.content}>
      <span>Новая ачивка</span>
      {prize.art ? <img src={prize.art} alt=""/> :
        <span className={s.medal}><Glyph name={(prize.icon || "workspace_premium") as IconName}/></span>}
      <h2 id="award-name">{prize.title}</h2>
      <button type="button" onClick={close}>{more ? "Следующая ачивка" : "Класс!"}</button>
    </div>
  </dialog>,document.body);
}

export function AwardCelebration({id,collection}:{id:number; collection?:Collection}) {
  const grants=useQuery({queryKey:["profileAchievements",id],queryFn:()=>profileFeaturesApi.achievements(id),
    staleTime:60000,retry:false});
  const [queue,setQueue]=useState<Prize[]>([]);
  const seen=useRef<Record<string,string>|null>(null);
  useEffect(()=>{
    if(!collection || (!grants.data && !grants.isError)) return;
    const key="profkom-awards-v1-"+id;
    const list=prizes(collection, grants.data?.items);
    try {
      const stored=JSON.parse(localStorage.getItem(key) ?? "null");
      if(stored && typeof stored==="object") seen.current=stored;
    } catch { /* Private browsing can disable storage. */ }
    const fresh=unseen(list,seen.current,performance.timeOrigin-5000);
    seen.current={...seen.current,...Object.fromEntries(list.map(p=>[p.key,p.date]))};
    try { localStorage.setItem(key,JSON.stringify(seen.current)); } catch { /* Keep the in-memory copy. */ }
    if(fresh.length) setQueue(old=>[...old,...fresh]);
  },[collection,grants.data,grants.isError,id]);
  if(!queue.length) return null;
  return <Celebration key={queue[0].key} prize={queue[0]} more={queue.length>1} close={()=>setQueue(old=>old.slice(1))}/>;
}
