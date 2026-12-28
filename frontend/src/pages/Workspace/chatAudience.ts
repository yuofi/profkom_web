import type { ChatAudience, ChatAudienceMode, ChatAudienceSelection, ManagedTaskChatContext } from "../../utils/api/taskChat.types";

const peopleCount = new Intl.PluralRules("ru");
export function audienceSize(count: number) {
  return `${count} ${peopleCount.select(count) === "few" ? "человека" : "человек"}`;
}

export function audienceMembers(audience: ChatAudience, mode: ChatAudienceMode, ids: number[] = []) {
  const excluded = new Set(audience.excluded_vk_ids);
  const selected = new Set(ids);
  const assignees = new Set(audience.assignment_vk_ids);
  return audience.members.filter(person => {
    if (mode === "selected") return selected.has(person.vk_id);
    if (mode === "none" || excluded.has(person.vk_id)) return false;
    return mode === "all" || (mode === "juniors" ? person.junior : assignees.has(person.vk_id));
  });
}

export function audienceProblem(context: ManagedTaskChatContext, selection?: ChatAudienceSelection) {
  const { audience } = context;
  if (!audience) return selection ? "Список участников недоступен. Проверьте чат или выключите рассылку." : "";
  const mode = selection?.mode ?? context.recipient_mode;
  if (mode === "none") return "";
  if (mode === "selected" && selection?.token !== audience.token) return "Состав изменился. Откройте список и подтвердите получателей заново.";
  if (mode === "assignees") {
    if (context.missing_vk_user_ids.length) return "Не у всех исполнителей привязан VK. Измените список получателей.";
    const present = new Set(audience.members.map(person => person.vk_id));
    const excluded = new Set(audience.excluded_vk_ids);
    if (audience.assignment_vk_ids.some(id => !present.has(id) && !excluded.has(id))) return "Не все исполнители есть в беседе. Измените список получателей.";
  }
  return audienceMembers(audience, mode, selection?.vk_ids).length ? "" : "Некого отметить. Выберите получателей или «Без упоминаний».";
}

export type ChatAudienceChoice = ChatAudienceSelection & { baseMode?: Exclude<ChatAudienceMode, "selected"> };
