import type { AccountingBatch } from "./api/kkr.api";

/** Hours as the KKR window writes them: a decimal comma and no grouping («2,5»); empty when not given. */
export const formatHours = (value: number | null) => value == null ? "" : String(value).replace(".", ",");

/** Typed hours: null when the field is empty, undefined while the text is not a number yet (a lone comma). */
export function parseHours(text: string): number | null | undefined {
  const value = text.trim().replace(",", ".");
  if (!value) return null;
  const hours = Number(value);
  return Number.isFinite(hours) && hours >= 0 ? hours : undefined;
}

const decimal = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const plural = new Intl.PluralRules("ru-RU");

type AccountingCard = {
  state: "empty" | "saved" | "excluded" | "readonly" | "correction";
  title: string;
  detail: string;
  action?: string;
};

/** The saved batch, including its current permissions, is shared with the KKR dialog. */
export function accountingCard(batch: AccountingBatch): AccountingCard {
  const included = batch.assignments.filter(row => !row.excluded);
  const excluded = batch.assignments.length - included.length;
  // A zero evaluation or zero hours is a saved value. Incomplete legacy rows are not.
  const rated = included.filter(row => row.evaluation != null && row.hours != null);
  const hours = decimal.format(rated.reduce((sum, row) => sum + row.hours!, 0)) + " ч";
  const count = rated.length;
  const form = plural.select(count);
  const ratings = count + (form === "one" ? " оценка" : form === "few" ? " оценки" : " оценок");

  if (!batch.capabilities.includes("edit_assessment_inputs")) {
    const status = batch.season_closed ? "Сезон закрыт" : "Только просмотр";
    return { state: "readonly", title: "Посмотреть ККР", detail: count ? status + " · " + hours : status };
  }
  if (batch.season_closed) {
    return { state: "correction", title: "Исправить ККР", detail: "Сезон закрыт · Нужна причина" };
  }
  if (!batch.assignments.length) {
    return { state: "readonly", title: "Посмотреть ККР", detail: "Исполнителей нет" };
  }
  if (!included.length) {
    return { state: "excluded", title: "Все исключены", detail: "Баллы не начисляются", action: "Изменить ККР" };
  }
  if (count < included.length) {
    return {
      state: "empty", title: "Заполнить ККР",
      detail: count ? `Оценено ${count} из ${included.length}` : "Часы и оценки исполнителей",
    };
  }
  const suffix = excluded ? ` · ${excluded} ${plural.select(excluded) === "one" ? "исключён" : "исключены"}` : "";
  return { state: "saved", title: "ККР заполнен", detail: ratings + " · " + hours + suffix, action: "Изменить ККР" };
}
