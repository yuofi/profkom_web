// @vitest-environment jsdom
import { expect, it } from "vitest";
import { practiceURL, rememberGuide } from "../../utils/guideResume";
import { tourBounds } from "./tourBounds";
import { prizes, unseen } from "./celebrationQueue";
import { guideCollection } from "../../mocks/guideCollection";
import type { AchievementGrant } from "../../utils/api/profileFeatures.api";

it("keeps the router entry and resumes only known training paths", () => {
  history.replaceState({idx:7, key:"ab"}, "");
  rememberGuide("profkomPractice", {lesson:"tracker", index:20, next:true});
  expect(practiceURL(history.state.profkomPractice)).toBe("/training.html?lesson=tracker&next=kkr&resume=20");
  expect(practiceURL({lesson:"master", index:8})).toBe("/training.html?lesson=master&resume=8");
  expect(practiceURL({lesson:"/tasks",index:3})).toBeNull();
  expect(practiceURL({lesson:"responsible",index:-1})).toBeNull();
  rememberGuide("profkomPractice", null);
  expect(history.state).toEqual({idx:7,key:"ab"});
});

it("measures only available actions, including buttons wrapped onto another line", () => {
  const group=document.createElement("div");
  group.setAttribute("aria-label","Действия блока");
  group.innerHTML='<a href="/tasks">Задачи</a><button>Настройки</button><button hidden>ККР</button>';
  group.getBoundingClientRect=()=>new DOMRect(0,0,900,300);
  group.children[0].getBoundingClientRect=()=>new DOMRect(50,10,90,32);
  group.children[1].getBoundingClientRect=()=>new DOMRect(50,56,110,32);
  expect(tourBounds(group)).toMatchObject({left:50,top:10,width:110,height:78});
  group.children[1].setAttribute("hidden","");
  expect(tourBounds(group).width).toBe(90);
});

it("excludes unrelated actions from meetings and reports", () => {
  const nav=document.createElement("div");
  nav.setAttribute("aria-label","Действия подмероприятия");
  nav.innerHTML='<a href="/kkr"></a><a href="/reports?owner_id=2"></a><a href="/meetings/subevent/2"></a><a href="/merits"></a>';
  Array.from(nav.children).forEach((a,i)=>{a.getBoundingClientRect=()=>new DOMRect(i*100,10,84,38)});
  expect(tourBounds(nav)).toMatchObject({left:100,width:184,height:38});
});

it("celebrates new grants and re-awards once, never an old shelf or revoked grant", () => {
  const run=guideCollection();
  const baseline=run({kind:"visit"});
  const before=prizes(baseline);
  expect(unseen(before,null,Date.parse("2026-12-11"))).toEqual([]);
  const first=run({kind:"find",value:"/"});
  expect(unseen(prizes(first),baseline.earned,0).map(p=>p.key)).toEqual(["duck"]);
  for(const value of ["/blocks","/events","/calendar","/tasks","/contacts"]) run({kind:"find",value});
  const all=run({kind:"find",value:"/materials"});
  expect(unseen(prizes(all),first.earned,0).map(p=>p.key)).toEqual(["hunter"]);
  expect(unseen(prizes(all),all.earned,0)).toEqual([]);
  expect(unseen(prizes(all),{...all.earned,duck:"old"},0).map(p=>p.key)).toEqual(["duck"]);
  const grant={grant_id:"one",issued_at:"2026-12-12",achievement:{title:"Спасибо"}} as AchievementGrant;
  expect(unseen(prizes(all,[grant,{...grant,revoked_at:"2026-12-13"}]),all.earned,0).map(p=>p.title)).toEqual(["Спасибо"]);
});
