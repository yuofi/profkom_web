import type { UserRef } from "./contract";

export type ChatScope = { kind: "block" | "event"; id: string };
export interface ChatBinding {
  binding_id: string;
  revision: number;
  provider: "vk";
  bot_identity: number;
  peer_id: number;
  title: string;
  state: "linked" | "unavailable";
  confirmed_at: string;
  observed_at: string;
}
export interface ChatSettings {
  scope: ChatScope;
  revision: number;
  binding: ChatBinding | null;
  capabilities: string[];
  audience?: ChatAudience | null;
}
export interface ChatLinkCode { code: string; command: string; expires_at: string; revision: number }
export type TaskChatContext = { available: false; reason: string } | ManagedTaskChatContext;
export interface ManagedTaskChatContext {
  scope: ChatScope;
  binding: ChatBinding | null;
  available: boolean;
  reason: string | null;
  can_manage: true;
  bot_online: boolean;
  recipient_mode: "all" | "assignees";
  missing_vk_user_ids: number[];
  audience?: ChatAudience | null;
}
export interface ChatAudienceMember { vk_id: number; name: string; junior: boolean }
export interface ChatAudience {
  token: string;
  revision: number;
  excluded_vk_ids: number[];
  assignment_vk_ids: number[];
  members: ChatAudienceMember[];
}
export type ChatAudienceMode = "all" | "assignees" | "juniors" | "selected" | "none";
export interface ChatAudienceSelection { mode: ChatAudienceMode; token: string; vk_ids?: number[] }
export interface ChatExclusions extends Pick<ChatAudience, "excluded_vk_ids"> {
  binding_revision: number;
  expected_revision: number;
}
export interface TaskChatAnnouncement {
  announcement_id: string;
  state: "pending" | "sending" | "sent" | "failed" | "partial" | "cancelled";
  revision: number;
  error_code: string | null;
  sent_at: string | null;
  created_at: string;
  created_by: UserRef;
  capabilities: string[];
}
