import type { FormerProfile, FormerContact, ArchivedAccount, AvatarPreset } from "./contract";
import { api } from "./index";
import type { ContactInfoOut, ContactSummary, Gender } from "./types";
import { normalizeApiError, idPath, allPages as page, request } from "./request";
export type ContactColumn = "name" | "group_number" | "blocks" | "email" | "tg" | "vk";
export const directoryApi = {
  contacts: () => request<ContactSummary[]>("get", "/contacts"),
  search: (filters: { q?: string; budget?: boolean; gender?: Gender }, signal?: AbortSignal) =>
    request<ContactSummary[]>("post", "/contacts/filter", { ...filters, in_profcom: true }, undefined, signal),
  /** Only the full profile requests contact details. Hidden participants return []. */
  contact: (userId: number) => request<ContactInfoOut[]>("get", "/contacts", undefined, { user_id: userId, in_profcom: true }),
  formerProfile: async (userId: number) => {
    try {
      return await request<FormerProfile>("get", `/profiles/${userId}/former`);
    } catch (error) {
      if (normalizeApiError(error).status === 404) return null;
      throw error;
    }
  },
  former: () => page<FormerContact>("/contacts/archive"),
  saveFormer: (data: Omit<FormerContact, "contact_id" | "profile_user_id" | "revision" | "capabilities"> & { expected_revision?: number }, id?: string) =>
    request<FormerContact>(
      id ? "patch" : "post",
      `/contacts/archive${id ? `/${idPath(id)}` : ""}`,
      data,
    ),
  copyColumn: (user_ids: number[], field: ContactColumn, signal: AbortSignal) =>
    request<{ values: string[] }>("post", "/contacts/export", { user_ids, fields: [field], format: "copy" }, undefined, signal),
  exportContacts: async (user_ids: number[], fields: ContactColumn[], signal: AbortSignal) => {
    try {
      return (await api.post<Blob>("/contacts/export", { user_ids, fields, format: "xlsx" }, { responseType: "blob", signal })).data;
    } catch (error) { throw normalizeApiError(error); }
  },
  avatars: () => request<{ items: AvatarPreset[] }>("get", "/avatars"),
  avatar: (data: { preset_id: string } | { file_id: string }) =>
    request<ContactInfoOut>("put", "/profile/me/avatar", data),
  archived: () => page<ArchivedAccount>("/accounts/archive"),
  archive: (id: number, reason: string) =>
    request<void>("post", `/accounts/${id}/archive`, { reason }),
  restore: (
    id: number,
    master_conflicts: { block_id: string; keep_user_id: number }[],
    block_scope_mappings: { role_assignment_id: string; block_id: string }[] = [],
  ) => request<void>("post", `/accounts/${id}/restore`, { master_conflicts, block_scope_mappings }),
};
