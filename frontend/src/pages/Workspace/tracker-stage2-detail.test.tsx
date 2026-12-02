// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { TrackerParentSelector } from "./TrackerParentSelector";
import { act, useState } from "react";
import { afterEach,expect,it,vi } from "vitest";
import { createFixtures } from "../../mocks/fixtures";
import { mountWorkspace,waitForPage,change,submit } from "../../test/workspace";
import { tasksApi } from "../../utils/api/tasks.api";
import { ApiError } from "../../utils/api/request";
import type { Task,TaskLink } from "../../utils/api/contract";
import { TaskPlanningEditor } from "./TrackerTaskPlanning";
import { ChecklistDraftFields, TrackerTaskChecklist } from "./TrackerTaskChecklist";
import type { ChecklistDraft } from "./trackerStage2Drafts";
import { TrackerTaskRelations } from "./TrackerTaskRelations";
import { TrackerTaskHistoryDiff } from "./TrackerTaskHistoryDiff";
let page:Awaited<ReturnType<typeof mountWorkspace>>|undefined;
afterEach(async()=>{await page?.cleanup();page=undefined;vi.restoreAllMocks();});
const task=():Task=>({...createFixtures("chair").tasks[0],task_type:"task",priority:"normal",starts_at:"2026-10-20T09:00:00Z",deadline_at:"2026-10-30T09:00:00Z",checklist:[{item_id:"first",text:"Первый шаг",checked:false},{item_id:"second",text:"Второй шаг",checked:true}],links:[],children:[],revision:7,capabilities:["edit_task_metadata","edit_task_checklist","toggle_task_checklist","manage_task_links","edit_task"]});
const button=(text:string)=>[...page!.container.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent===text)!;
it("milestone editing submits only public planning with the original revision",async()=>{
 const original=task(),write=vi.spyOn(tasksApi,"update").mockResolvedValue({...original,task_type:"milestone",priority:"urgent",starts_at:null,revision:8});
 page=await mountWorkspace(<TaskPlanningEditor task={original} onClose={()=>{}}/>);await change(page.container.querySelector<HTMLSelectElement>('[name="task_type"]')!,"milestone");await change(page.container.querySelector<HTMLSelectElement>('[name="priority"]')!,"urgent");expect(page.container.querySelector('[name="starts_at"]')).toBeNull();expect(page.container.textContent).not.toContain("Цели");
 await submit(page.container.querySelector("form")!);await waitForPage(page);expect(write).toHaveBeenCalledExactlyOnceWith(original.task_id,{expected_revision:7,task_type:"milestone",priority:"urgent"});
});
it("a stale planning edit keeps its values and does not silently rebase",async()=>{
 const original=task(),write=vi.spyOn(tasksApi,"update").mockRejectedValue(new ApiError("Изменения другого участника",409,"revision_conflict"));
 page=await mountWorkspace(<TaskPlanningEditor task={original} onClose={()=>{}}/>);await change(page.container.querySelector<HTMLSelectElement>('[name="priority"]')!,"high");await submit(page.container.querySelector("form")!);await waitForPage(page);expect(page.container.querySelector<HTMLSelectElement>('[name="priority"]')!.value).toBe("high");expect(write.mock.calls[0][1].expected_revision).toBe(7);expect(page.container.querySelector('[role="alert"]')).not.toBeNull();
});
it("checklist toggling preserves stable IDs/order and uses the public task revision",async()=>{
 const original=task(),write=vi.spyOn(tasksApi,"toggleChecklist").mockResolvedValue({...original,checklist:original.checklist!.map(i=>({...i,checked:true})),revision:8});
 page=await mountWorkspace(<TrackerTaskChecklist task={original}/>);await act(async()=>page!.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());await waitForPage(page);
 expect(write).toHaveBeenCalledExactlyOnceWith(original.task_id,"first",{expected_revision:7,checked:true});expect(page.client.getQueryData(["tasks",original.task_id])).toMatchObject({revision:8});
});
it("a refused checklist toggle keeps the old state and reports the conflict",async()=>{
 const original=task();vi.spyOn(tasksApi,"toggleChecklist").mockRejectedValue(new ApiError("Версия устарела",409));page=await mountWorkspace(<TrackerTaskChecklist task={original}/>);await act(async()=>page!.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());await waitForPage(page);expect(page.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);expect(page.container.querySelector('[role="alert"]')?.textContent).toContain("Версия устарела");
});
it("readers without checklist capability cannot toggle or edit its items",async()=>{
 const original={...task(),capabilities:[]},write=vi.spyOn(tasksApi,"update");page=await mountWorkspace(<TrackerTaskChecklist task={original}/>);expect([...page.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].every(i=>i.disabled)).toBe(true);expect(page.container.querySelector("button")).toBeNull();expect(write).not.toHaveBeenCalled();
});
it("checklist reordering submits existing IDs without recreating them",async()=>{
 const original=task(),write=vi.spyOn(tasksApi,"update").mockResolvedValue({...original,revision:8});page=await mountWorkspace(<TrackerTaskChecklist task={original}/>);await act(async()=>button("Изменить пункты").click());await act(async()=>page!.container.querySelector<HTMLButtonElement>('[aria-label="Опустить пункт 1"]')!.click());await submit(page.container.querySelector("form")!);await waitForPage(page);expect(write.mock.calls[0][1].checklist?.map(i=>i.item_id)).toEqual(["second","first"]);
});
it("relations show one epic and multiple milestones independently from the parent and expose inverse children",async()=>{
 const original=task();original.parent_task={task_id:"parent",task_key:"WEB-1",title:"Родитель"};const ref=(id:string,type:"task"|"milestone"|"epic")=>({task_id:id,task_key:id.toUpperCase(),title:id,status:"open" as const,starts_at:null,deadline_at:original.deadline_at,task_type:type});original.links=[{link_id:"e",kind:"epic",task:ref("epic","epic")},{link_id:"m1",kind:"milestone",task:ref("release","milestone")},{link_id:"m2",kind:"milestone",task:ref("design","milestone")}];original.children=[ref("child","task")];page=await mountWorkspace(<TrackerTaskRelations task={original} onEditParent={()=>{}}/>);expect(page.container.textContent).toContain("Входит в эпик");expect(page.container.textContent).toContain("Входит в вехи");expect(page.container.querySelector('a[href="/tasks/release"]')).not.toBeNull();expect(page.container.querySelector('a[href="/tasks/design"]')).not.toBeNull();expect(page.container.querySelector('a[href="/tasks/WEB-1"]')).not.toBeNull();expect(page.container.querySelector('a[href="/tasks/child"]')).not.toBeNull();
});
it("removing a relation sends its link ID with current public revision",async()=>{
 const original=task(),link:TaskLink={link_id:"link-1",kind:"related",task:{task_id:"other",task_key:"WEB-2",title:"Другая",status:"open",deadline_at:original.deadline_at,starts_at:null,task_type:"task"}};
 original.links=[link];
 const remove=vi.spyOn(tasksApi,"changeRelation").mockResolvedValue({...original,links:[],revision:8});
 page=await mountWorkspace(<TrackerTaskRelations task={original} onEditParent={()=>{}}/>);
 await act(async()=>page!.container.querySelector<HTMLButtonElement>('[aria-label="Действия со связью WEB-2"]')!.click());
 const item=[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item=>item.textContent==="Удалить связь")!;
 await act(async()=>item.click());
 expect(remove).not.toHaveBeenCalled();
 await act(async()=>button("Удалить связь").click());
 await waitForPage(page);
 expect(remove).toHaveBeenCalledExactlyOnceWith(original.task_id,{expected_revision:7,target_task_id:link.task.task_id,relation:"link",link_id:link.link_id,kind:null});
});
it("new public planning and checklist fields have readable history diffs",async()=>{
 page=await mountWorkspace(<TrackerTaskHistoryDiff changes={[{field:"task_type",before:"task",after:"milestone"},{field:"priority",before:"normal",after:"urgent"},{field:"checklist",before:["[ ] Первый"],after:["[x] Первый"]}]}/>);expect(page.container.textContent).toContain("Веха");expect(page.container.textContent).toContain("Срочный");expect(page.container.textContent).toContain("[x] Первый");
});

it("a revoked selected relation hides its cached title even while Query retains old data",async()=>{
 const target={...task(),task_id:"hidden-target",task_key:"PRIVATE-4",title:"Скрытая цель"};const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}});client.setQueryData(["tasks",target.task_id],target);vi.spyOn(tasksApi,"get").mockRejectedValue(new ApiError("Нет доступа",403));
 page=await mountWorkspace(<TrackerParentSelector value={target.task_id} onChange={()=>{}} initialParent={target} label="Связанная задача"/>,{client});expect(page.container.querySelector<HTMLInputElement>('[role="combobox"]')!.value).toContain("Скрытая цель");await act(async()=>{await client.invalidateQueries({queryKey:["tasks",target.task_id]});});await waitForPage(page);expect(page.container.querySelector<HTMLInputElement>('[role="combobox"]')!.value).toBe("Недоступная задача");expect(page.container.textContent).not.toContain("Скрытая цель");
});
it("a denied relation search removes cached options",async()=>{
 const target={...task(),task_id:"hidden-option",task_key:"PRIVATE-5",title:"Скрытый вариант"};const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}}),key=["tasks","parent-combobox","","","",""];client.setQueryData(key,{items:[target],next_cursor:null});vi.spyOn(tasksApi,"listPage").mockRejectedValue(new ApiError("Нет доступа",403));
 page=await mountWorkspace(<TrackerParentSelector value="" onChange={()=>{}} label="Связанная задача"/>,{client});await act(async()=>page!.container.querySelector<HTMLInputElement>('[role="combobox"]')!.focus());await waitForPage(page);expect(page.container.textContent).toContain("Скрытый вариант");await act(async()=>{await client.invalidateQueries({queryKey:key});});await waitForPage(page);expect(page.container.querySelectorAll('[role="option"]')).toHaveLength(0);expect(page.container.textContent).not.toContain("Скрытый вариант");
});

it("Enter in a checklist item adds the next item instead of submitting; Backspace only edits text",async()=>{
 const submitted=vi.fn();let latest:ChecklistDraft[]=[];
 function Wrapper(){const[items,setItems]=useState<ChecklistDraft[]>([{key:"a",text:"Первый",checked:false},{key:"b",text:"Третий",checked:false}]);latest=items;return <form onSubmit={event=>{event.preventDefault();submitted();}}><ChecklistDraftFields items={items} onChange={setItems}/></form>;}
 page=await mountWorkspace(<Wrapper/>);
 const press=async(field:HTMLInputElement,key:string)=>{let kept=true;await act(async()=>{kept=field.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true,cancelable:true}));});return kept;};
 const first=page.container.querySelector<HTMLInputElement>('[aria-label="Пункт чеклиста 1"]')!;
 expect(await press(first,"Enter")).toBe(false);expect(submitted).not.toHaveBeenCalled();
 expect(latest.map(item=>item.text)).toEqual(["Первый","","Третий"]);const empty=page.container.querySelector<HTMLInputElement>('[aria-label="Пункт чеклиста 2"]')!;expect(document.activeElement).toBe(empty);
 // Backspace in an empty item keeps it and its focus: the browser's own text editing is not prevented.
 expect(await press(empty,"Backspace")).toBe(true);
 expect(latest.map(item=>item.text)).toEqual(["Первый","","Третий"]);expect(document.activeElement).toBe(empty);
 expect(await press(first,"Backspace")).toBe(true);expect(latest).toHaveLength(3);
 // Only «×» removes an item.
 await act(async()=>page!.container.querySelector<HTMLButtonElement>('[aria-label="Удалить пункт 2"]')!.click());
 expect(latest.map(item=>item.text)).toEqual(["Первый","Третий"]);
});
it("held or repeated Backspace in an empty checklist item keeps it and leaves the previous item untouched",async()=>{
 let latest:ChecklistDraft[]=[];const onChange=vi.fn();
 function Wrapper(){const[items,setItems]=useState<ChecklistDraft[]>([{key:"a",text:"Первый",checked:true},{key:"b",text:"",checked:false}]);latest=items;return <ChecklistDraftFields items={items} onChange={next=>{onChange(next);setItems(next);}}/>;}
 page=await mountWorkspace(<Wrapper/>);
 const empty=page.container.querySelector<HTMLInputElement>('[aria-label="Пункт чеклиста 2"]')!;await act(async()=>empty.focus());
 for(const repeat of [false,true,true,true,true])await act(async()=>{empty.dispatchEvent(new KeyboardEvent("keydown",{key:"Backspace",repeat,bubbles:true,cancelable:true}));});
 expect(onChange).not.toHaveBeenCalled();expect(latest).toEqual([{key:"a",text:"Первый",checked:true},{key:"b",text:"",checked:false}]);
 expect(document.activeElement).toBe(empty);expect(page.container.querySelector<HTMLInputElement>('[aria-label="Пункт чеклиста 1"]')!.value).toBe("Первый");
});
it("an empty checklist is one compact add action for its editor",async()=>{
 page=await mountWorkspace(<TrackerTaskChecklist task={{...task(),checklist:[]}}/>);
 const section=page.container.querySelector('[aria-label="Чеклист задачи"]')!;
 expect(section.querySelector("h2")).toBeNull();expect(section.textContent).toBe("+ Добавить чеклист");
});
it("a saved new checklist closes and reopens with accepted server IDs",async()=>{
 let setCurrent:((task:Task)=>void)|undefined;const original={...task(),checklist:[]};function Wrapper(){const[current,set]=useState<Task>(original);setCurrent=set;return <TrackerTaskChecklist task={current}/>;}
 const write=vi.spyOn(tasksApi,"update").mockImplementation(async(_,data)=>{const saved:Task={...original,revision:data.expected_revision+1,checklist:(data.checklist??[]).map(item=>({...item,item_id:item.item_id??"server-item"}))};setCurrent!(saved);return saved;});
 page=await mountWorkspace(<Wrapper/>);await act(async()=>button("+ Добавить чеклист").click());await act(async()=>button("+ Добавить пункт").click());await change(page.container.querySelector<HTMLInputElement>('[aria-label="Пункт чеклиста 1"]')!,"Новый пункт");await submit(page.container.querySelector("form")!);await waitForPage(page);expect(page.container.querySelector("dialog")).toBeNull();await act(async()=>button("Изменить пункты").click());await change(page.container.querySelector<HTMLInputElement>('[aria-label="Пункт чеклиста 1"]')!,"Другая формулировка");await submit(page.container.querySelector("form")!);await waitForPage(page);expect(write.mock.calls[1][1]).toMatchObject({expected_revision:8,checklist:[{item_id:"server-item",text:"Другая формулировка",checked:false}]});
});

it("a reader may tick existing items without gaining checklist text editing",async()=>{
 const original={...task(),capabilities:["toggle_task_checklist"]},toggle=vi.spyOn(tasksApi,"toggleChecklist").mockResolvedValue({...task(),revision:8}),edit=vi.spyOn(tasksApi,"update");page=await mountWorkspace(<TrackerTaskChecklist task={original}/>);const checkbox=page.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;expect(checkbox.disabled).toBe(false);expect(page.container.querySelector("button")).toBeNull();await act(async()=>checkbox.click());await waitForPage(page);expect(toggle).toHaveBeenCalledExactlyOnceWith(original.task_id,"first",{expected_revision:7,checked:true});expect(edit).not.toHaveBeenCalled();
});
