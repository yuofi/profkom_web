import { practiceMode } from "../../utils/demoData";
import { AwardCelebration } from "./AwardCelebration";
import { HiddenDuck } from "./HiddenDuck";
import { PARTICIPANT_GUIDE_MATERIAL_ID, TRACKER_GUIDE_MATERIAL_ID, KKR_GUIDE_MATERIAL_ID } from "./siteTourLaunch";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { useSession } from "../../utils/session";
import { Card, Page, QueryState, RouteLink } from "./WorkspaceUI";
import { ProfileAchievements } from "./ProfileAchievements";
import { CollectionView } from "./CollectionView";
import { collectionOf, reorderBadges, suggestIdea, keyFor, update, visit } from "../../utils/api/collection.api";
import w from "./Workspace.module.css";

export function CollectionCard({ id, full = false, former = false }: { id:number; full?:boolean; former?:boolean }) {
  const { session } = useSession();
  const client = useQueryClient();
  const navigate = useNavigate();
  const own = !former && session?.user_id === id;
  const {pathname} = useLocation();
  const query = useQuery({
    queryKey: own ? keyFor(id) : [former ? "formerCollection" : "publicCollection", id],
    queryFn: own ? visit : () => collectionOf(id),
    retry:false,
  });
  if (former && query.isSuccess && !query.data.visible.length) return null;
  return <Card title={former ? "Ачивки" : undefined}><QueryState loading={query.isLoading} error={query.error} retry={()=>void query.refetch()}>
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

export function PilotVisit({id}: {id:number}) {
  if (practiceMode) return null;
  return <CollectionActivity id={id}/>;
}

function CollectionActivity({id}: {id:number}) {
  const {pathname} = useLocation();
  const client = useQueryClient();
  const state = useQuery({queryKey:keyFor(id),queryFn:visit,staleTime:60000,retry:false});
  const found = useMutation({
    mutationFn:(path:string)=>update("find",path),
    onSuccess:data=>client.setQueryData(keyFor(id),data),
  });
  return <>
    <AwardCelebration id={id} collection={state.data} />
    {state.data?.found && !state.data.found.includes(pathname) &&
      <HiddenDuck key={pathname} path={pathname} busy={found.isPending} collect={()=>found.mutate(pathname)} />}
  </>;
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
