import { PARTICIPANT_GUIDE_MATERIAL_ID, TRACKER_GUIDE_MATERIAL_ID, KKR_GUIDE_MATERIAL_ID } from "./siteTourLaunch";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { useSession } from "../../utils/session";
import { Card, Page, QueryState, RouteLink } from "./WorkspaceUI";
import { ProfileAchievements } from "./ProfileAchievements";
import { CollectionView } from "./CollectionView";
import { collectionOf, reorderBadges, suggestIdea, keyFor, update, visit } from "../../utils/api/collection.api";
import s from "./Collection.module.css";
import w from "./Workspace.module.css";

export function CollectionCard({ id, full = false }: { id:number; full?:boolean }) {
  const { session } = useSession();
  const client = useQueryClient();
  const navigate = useNavigate();
  const own = session?.user_id === id;
  const {pathname} = useLocation();
  const query = useQuery({
    queryKey: own ? keyFor(id) : ["publicCollection", id],
    queryFn: own ? visit : () => collectionOf(id),
    retry:false,
  });
  return <Card><QueryState loading={query.isLoading} error={query.error} retry={()=>void query.refetch()}>
    {!query.error && query.data && <CollectionView key={id} data={query.data} own={own} full={full}
      openPage={()=>navigate(pathname+"?view=achievements")}
      save={async (kind,key)=>{ client.setQueryData(keyFor(id), await update(kind,key)); }}
      reorder={async order=>{ client.setQueryData(keyFor(id), await reorderBadges(order)); }}
      suggest={async (title, body, token)=>{
        const result = await suggestIdea(title,body,token);
        void client.invalidateQueries({queryKey:["feedbackMine"]});
        void client.invalidateQueries({queryKey:["supportReports"]});
        return result.task_key ? "Обращение "+result.task_key+" создано." : "Обращение сохранено и ожидает подключения очереди.";
      }}
      support={()=>navigate("/support")}/>}
  </QueryState></Card>;
}

export function CollectionPage({id}: {id:number}) {
  const {pathname} = useLocation();
  return <Page title="Ачивки" actions={<RouteLink to={pathname}>К профилю</RouteLink>}>
    <div className={w.stack}>
      <CollectionCard id={id} full/>
      <ProfileAchievements userId={id} inCollection/>
    </div>
  </Page>;
}

const spots = ["/","/blocks","/events","/calendar","/tasks","/contacts","/materials"];
export function PilotVisit({id}: {id:number}) {
  const {pathname} = useLocation();
  const client = useQueryClient();
  const state = useQuery({queryKey:keyFor(id),queryFn:visit,staleTime:60000,retry:false});
  const found = useMutation({
    mutationFn:(path:string)=>update("find",path),
    onSuccess:data=>client.setQueryData(keyFor(id),data),
  });
  const index = spots.indexOf(pathname);
  if (!state.data?.found || index<0 || state.data.found.includes(pathname)) return null;
  return <button aria-label="Уточка" className={s.duck} style={{top:128+index*73}}
    disabled={found.isPending} onClick={()=>found.mutate(pathname)}><img alt="" src="/achievements/duck.jpg"/></button>;
}

export function ReadGuide({id, material}: {id:number; material:string}) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error,setError] = useState(false);
  const state = useQuery({queryKey:keyFor(id), queryFn:visit,staleTime:60000});
  const key = material === PARTICIPANT_GUIDE_MATERIAL_ID ? "site"
    : material === KKR_GUIDE_MATERIAL_ID ? "kkr" : material === TRACKER_GUIDE_MATERIAL_ID ? "tracker" : null;
  if (!key) return null;
  const read = state.data?.read?.includes(key);
  return <div className={w.row}>
    <button className={w.button} disabled={read || busy} onClick={async ()=>{
      setBusy(true);
      try { client.setQueryData(keyFor(id), await update("read",material));setError(false); }
      catch { setError(true); }
      finally { setBusy(false); }
    }}>{read ? "✓ Прочитано" : "Отметить как прочитанное"}</button>
    {read && <RouteLink to="/profile?view=achievements">Мои ачивки</RouteLink>}
    {error && <span role="alert">Не удалось сохранить отметку.</span>}
  </div>;
}
