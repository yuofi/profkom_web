import type { Collection } from "../../utils/api/collection.api";
import type { AchievementGrant } from "../../utils/api/profileFeatures.api";
import { badges } from "./badges";

export type Prize = { key: string; date: string; title: string; art?: string; icon?: string };

export function prizes(collection?: Collection, grants?: AchievementGrant[]): Prize[] {
  const personal = Object.entries(collection?.earned ?? {}).flatMap(([key, date]) =>
    Object.hasOwn(badges, key) ? [{key, date, title: badges[key][0], art: "/achievements/"+key+".jpg"}] : []);
  const team = (grants ?? []).filter(grant => !grant.revoked_at).map(grant => ({
    key: "grant-"+grant.grant_id, date:grant.issued_at, title:grant.achievement.title, icon:grant.achievement.icon,
  }));
  return [...personal, ...team];
}

// Only opaque grant keys and issue times are retained. The time distinguishes
// a later re-award from a refetch, a reordered shelf or a repeated mutation.
export function unseen(list: Prize[], seen: Record<string,string> | null, since: number) {
  return list.filter(item => seen ? seen[item.key] !== item.date : Date.parse(item.date) >= since);
}
