import { CollectionCard, CollectionPage } from "../../components/Workspace/Collection";
import { pilot } from "../../utils/api/collection.api";
import { useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ProfileBadge } from "../../components/ProfileBadge/ProfileBadge";
import { Card, Empty, Page, QueryState, RouteLink } from "../../components/Workspace/WorkspaceUI";
import { directoryApi } from "../../utils/api/directory.api";
import type { ContactSummary } from "../../utils/api/types";
import { useSession } from "../../utils/session";
import w from "../../components/Workspace/Workspace.module.css";
import { ProfileActivity } from "../../components/Workspace/ProfileActivity";
import { ProfileAchievements } from "../../components/Workspace/ProfileAchievements";
import { ProfileTeams } from "../../components/Workspace/ProfileTeams";

/** Only an authorized full profile read may populate the contact links. */
export function MemberProfilePage() {
  const { id = "" } = useParams();
  const { session } = useSession();
  const client = useQueryClient();
  const userId = /^[1-9][0-9]*$/.test(id) ? Number(id) : null;
  const query = useQuery({
    queryKey: ["contacts", "one", userId],
    queryFn: () => directoryApi.contact(userId!),
    enabled: userId !== null,
    gcTime: 0,
    staleTime: 0,
  });
  const person = query.data?.find((item) => item.user_id === userId && item.in_profcom);
  // A warm directory supplies only the heading while the individual read is in flight.
  const heading = query.isLoading
    ? client.getQueryData<ContactSummary[]>(["contacts"])?.find(item => item.user_id === userId && item.in_profcom)
    : person;
  const [params] = useSearchParams();
  if (pilot && person && params.get("view") === "achievements") return <CollectionPage id={person.user_id} />;
  return <Page title={heading ? [heading.surname, heading.name, heading.patronymic].filter(Boolean).join(" ") : "Профиль участника"} actions={<RouteLink to="/contacts">Все контакты</RouteLink>}>
    <QueryState loading={query.isLoading} error={query.error} keepDataOnError={!!query.data} retry={() => void query.refetch()}>
      <div className={w.stack}>
      {person ? <div className={w.columns}>
        {pilot ? <div className={w.stack}>
          <ProfileBadge key={person.user_id} user={person} readOnly />
          <CollectionCard id={person.user_id}/>
        </div> : <ProfileBadge key={person.user_id} user={person} readOnly />}
        <div className={w.stack}>
          {session?.user_id === person.user_id && <Card title="Мой профиль"><RouteLink to="/profile">Управление своим профилем</RouteLink></Card>}
          <ProfileTeams userId={person.user_id} />
        </div>
      </div> : <Empty>Профиль участника недоступен в текущем справочнике.</Empty>}
      {person && <>{!pilot && <ProfileAchievements userId={person.user_id} />}<ProfileActivity userId={person.user_id} hideCurrent /></>}
      </div>
    </QueryState>
  </Page>;
}
