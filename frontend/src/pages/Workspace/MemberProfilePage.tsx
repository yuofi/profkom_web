import { CollectionCard, CollectionPage } from "../../components/Workspace/Collection";
import { pilot } from "../../utils/api/collection.api";
import { useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ProfileBadge } from "../../components/ProfileBadge/ProfileBadge";
import { Avatar } from "../../components/Avatar/Avatar";
import { ContactLinks } from "./ContactLinks";
import { Card, Empty, Page, QueryState, RouteLink } from "../../components/Workspace/WorkspaceUI";
import { directoryApi } from "../../utils/api/directory.api";
import type { ContactSummary } from "../../utils/api/types";
import { useSession } from "../../utils/session";
import w from "../../components/Workspace/Workspace.module.css";
import { ProfileActivity } from "../../components/Workspace/ProfileActivity";
import { ProfileAchievements, FormerAchievements } from "../../components/Workspace/ProfileAchievements";
import { ProfileTeams } from "../../components/Workspace/ProfileTeams";

/** Only an authorized full profile read may populate the contact links. */
export function MemberProfilePage() {
  const { id = "" } = useParams();
  const { session } = useSession();
  const client = useQueryClient();
  const userId = /^[1-9][0-9]*$/.test(id) ? Number(id) : null;
  const query = useQuery({
    queryKey: ["contacts", "one", userId],
    queryFn: async () => {
      const contacts = await directoryApi.contact(userId!);
      if (contacts.length) {
        return { person: contacts.find(item => item.user_id === userId && item.in_profcom) };
      }
      const former = await directoryApi.formerProfile(userId!);
      return { former: former?.user_id === userId ? former : null };
    },
    enabled: userId !== null,
    gcTime: 0,
    staleTime: 0,
  });
  const { person, former } = query.isSuccess ? query.data : {};
  // A warm directory supplies only the heading while the individual read is in flight.
  const heading = query.isLoading
    ? client.getQueryData<ContactSummary[]>(["contacts"])?.find(item => item.user_id === userId && item.in_profcom)
    : person ?? former;
  const [params] = useSearchParams();
  if (pilot && person && params.get("view") === "achievements") return <CollectionPage id={person.user_id} />;
  const title = heading ? [heading.surname, heading.name, heading.patronymic].filter(Boolean).join(" ") : "Профиль участника";
  return <Page title={title} actions={former
    ? <RouteLink to="/contacts/former">Бывшие участники</RouteLink>
    : <RouteLink to="/contacts">Все контакты</RouteLink>}>
    <QueryState loading={query.isLoading} error={query.error} retry={() => void query.refetch()}>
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
      </div> : former ? <>
        <Card>
          <div className={w.row}>
            <Avatar name={title} src={former.avatar_url ?? undefined} size={96} />
            <div className={w.stack}>
              <span className={w.badge}>Бывший участник</span>
              {(former.tg || former.vk) && <ContactLinks tg={former.tg} vk={former.vk} />}
            </div>
          </div>
        </Card>
        {pilot && <CollectionCard id={former.user_id} former full />}
        <FormerAchievements achievements={former.achievements} />
      </> : <Empty>Профиль участника недоступен в текущем справочнике.</Empty>}
      {person && <>{!pilot && <ProfileAchievements userId={person.user_id} />}<ProfileActivity userId={person.user_id} hideCurrent /></>}
      </div>
    </QueryState>
  </Page>;
}
