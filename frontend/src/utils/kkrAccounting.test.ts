import { expect, it } from "vitest";
import { emptyCriteria } from "./api/contract";
import type { AccountingBatch, AccountingRow } from "./api/kkr.api";
import { accountingCard, formatHours, parseHours } from "./kkrAccounting";

const row = (hours: number | null, evaluation: AccountingRow["evaluation"], excluded = false, index = 0): AccountingRow => ({
  assignment_id: `a${index}`, assignee: { user_id: index, display_name: `Исполнитель ${index}`, avatar_url: null },
  hours, evaluation, excluded, comment: null, score: null, effective_completed_at: null, revision: 1, is_current: true,
});
const batch = (rows: AccountingRow[], criteria = emptyCriteria()): AccountingBatch => ({
  task_id: "task", public_revision: 1, revision: 1, criteria, closed_at: null, season_closed: false,
  assigned_at: "2026-11-01T09:00:00Z", deadline_at: null, assignments: rows.map((value, index) => ({ ...value, assignment_id: `a${index}` })), capabilities: ["edit_assessment_inputs"],
});

it("shows a first action without empty counters or criteria", () => {
  expect(accountingCard(batch([row(null, null), row(2, null)]))).toEqual({
    state: "empty", title: "Заполнить ККР", detail: "Часы и оценки исполнителей",
  });
  expect(accountingCard(batch([row(1, 1), row(null, 1)]))).toMatchObject({ state: "empty", detail: "Оценено 1 из 2" });
});

it("counts zero as saved and skips excluded people and their hours", () => {
  const criteria = { ...emptyCriteria(), unique: true, creative: true };
  expect(accountingCard(batch([row(1.5, null, true), row(2.5, 1), row(3, 0), row(4, 1.5)], criteria)))
    .toEqual({ state: "saved", title: "ККР заполнен", detail: "3 оценки · 9,5 ч · 1 исключён", action: "Изменить ККР" });
  expect(accountingCard(batch([row(0, 0)]))).toMatchObject({ state: "saved", detail: "1 оценка · 0 ч" });
  expect(accountingCard(batch([row(0.1, 1), row(0.2, -1)]))).toMatchObject({ detail: "2 оценки · 0,3 ч" });
});

it("uses Russian plurals and distinguishes no people from explicit exclusions", () => {
  const rows = (n: number) => Array.from({ length: n }, () => row(1, 1));
  expect(accountingCard(batch(rows(11))).detail).toBe("11 оценок · 11 ч");
  expect(accountingCard(batch(rows(21))).detail).toBe("21 оценка · 21 ч");
  expect(accountingCard(batch([row(1, 1), row(1, null, true), row(1, null, true)])).detail)
    .toBe("1 оценка · 1 ч · 2 исключены");
  expect(accountingCard(batch([row(1, null, true)]))).toMatchObject({
    state: "excluded", title: "Все исключены", detail: "Баллы не начисляются", action: "Изменить ККР",
  });
  expect(accountingCard(batch([]))).toMatchObject({ title: "Посмотреть ККР", detail: "Исполнителей нет" });
});

it("follows the batch capability in open and closed seasons", () => {
  const saved = batch([row(7.5, 1)]);
  expect(accountingCard({ ...saved, capabilities: [] })).toMatchObject({ state: "readonly", detail: "Только просмотр · 7,5 ч" });
  expect(accountingCard({ ...saved, season_closed: true, capabilities: [] })).toEqual({
    state: "readonly", title: "Посмотреть ККР", detail: "Сезон закрыт · 7,5 ч",
  });
  expect(accountingCard({ ...saved, season_closed: true })).toEqual({
    state: "correction", title: "Исправить ККР", detail: "Сезон закрыт · Нужна причина",
  });
});

it("formats entered hours with a comma, preserving zero and empty values", () => {
  expect(formatHours(2.5)).toBe("2,5");
  expect(formatHours(0)).toBe("0");
  expect(formatHours(null)).toBe("");
});

it("reads typed hours with a comma or a dot; an empty field is no hours and a lone comma is not a number yet", () => {
  expect(parseHours("2,5")).toBe(2.5);expect(parseHours(" 3.25 ")).toBe(3.25);expect(parseHours("4,")).toBe(4);expect(parseHours("0")).toBe(0);
  expect(parseHours("")).toBeNull();expect(parseHours("  ")).toBeNull();
  expect(parseHours(",")).toBeUndefined();expect(parseHours("-1")).toBeUndefined();
});
