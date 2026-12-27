export interface TokenPair {
  access_token: string;
  refresh_token: string;
  token_type?: string;
}

export interface RefreshRequest {
  refresh_token: string;
}

export interface RefreshResponse {
    access_token: string;
    refresh_token: string;
}

// То, что отправляется при регистрации пользователя
export type Gender = "unspecified" | "female" | "male";
export interface UserIn {
  gender: Exclude<Gender, "unspecified">;
  name: string;
  surname: string;
  patronymic: string;
  no_patronymic?: boolean;
  password: string;
  group_number: number;
  tg: string;
  phone: string;
  vk: string;
  funding: "budget" | "contract";
  residence: string;
  email: string;
}

export interface LoginIn {
  email: string;
  password: string;
}

// То, что приходит с бэкенда при запросе профиля
export interface UserOut {
  user_id: number;
  kkr_name: string;
  /** Legacy only; never display or use as a contribution source. */
  kkr_score?: number;
  /** null when the stored group is not a number yet (an unfinished VK application). */
  group_number: number | null;
  blocks: string;
  banned: boolean;
  super_user: boolean;
  admin: boolean;
  pgas_admin: boolean;
  photo_url?: string;
  events_roles?: string;
}

// Данные контакта (используется при регистрации)
export interface ContactInfoIn {
  participation_periods?: { from_year: number; to_year: number }[];
  surname: string;
  name: string;
  patronymic: string;
  kkr_name: string;
  group_number: string;
  location: string;
  blocks: string;
  phone: string;
  vk: string;
  tg: string;
  email: string;
  budget: boolean;
  in_profcom: boolean;
  photo_url?: string;
}


export interface ContactInfoOut extends ContactInfoIn {
  gender?: Gender;
  /** Legacy only; absent in safe API responses. */
  kkr_score?: number;
  user_id: number;
  events_roles?: string;
}

/** The directory list, pickers and previews never receive profile-only fields. */
export type ContactSummary = Pick<ContactInfoOut,
  "user_id" | "surname" | "name" | "patronymic" | "group_number" | "blocks" | "in_profcom" | "photo_url"
>;

export interface MeOut extends ContactInfoOut  {
    banned: boolean;
    super_user: boolean;
    admin: boolean;
    has_password?: boolean;
    pgas_admin?: boolean;
}


export interface ProfileUpdate {
  gender?: Exclude<Gender, "unspecified">;
  participation_periods?: { from_year: number; to_year: number }[];
  surname?: string;
  name?: string;
  patronymic?: string;
  kkr_name?: string;
  group_number?: string;
  location?: string;
  blocks?: string;
  phone?: string;
  vk?: string;
  tg?: string;
  email?: string;
  budget?: boolean;
  in_profcom?: boolean;
  photo_url?: string;
  events_roles?: string;
}

export interface ContactFilter {
  gender?: Gender;
  group_number?: number;
  blocks?: string;
  in_profcom?: boolean;
  budget?: boolean;
}

export interface BlockOut {
  name: string;
  master: string;
  hr: string;
  cnt_of_human: number;
  arr_of_human: number[];
}

export interface BlockIn {
  name: string;
  master: string;
  hr?: string;
  cnt_of_human?: number;
  arr_of_human?: number[];
}

export interface BlockUpdate {
  master?: string;
  hr?: string;
  cnt_of_human?: number;
  arr_of_human?: number[];
}

export interface PgasEntryIn {
  title: string;
  year: number;
  file_url: string;
  file_name?: string;
  file_type?: string;
  half_year?: 1 | 2;
}

export interface PgasEntryOut {
  entry_id: number;
  title: string;
  year: number;
  file_url: string;
  file_name: string;
  file_type: string;
  created_at: string;
  uploaded_by: number | null;
  half_year?: 1 | 2 | null;
  revision?: number;
}

export type PilotKind = "combined" | "project1" | "project2" | "main" | "sub" | "support" | "reps";
export interface PilotChoice {
  event_id?: string;
  subevents?: string[];
  key: string;
  kind: PilotKind;
  section: string;
  title: string;
  name: string;
}
export interface PilotRow extends PilotChoice {
  id: string;
  revision: number;
  batch: string;
  status: "review" | "approved" | "signing" | "published";
  season: string;
  started: string;
  due: string | null;
  file: string | null;
  count: number;
  changes: number;
}
export interface PilotSigners {
  revision: number;
  signers: [string, string][];
}
export interface PilotRegistry {
  options: PilotChoice[];
  seasons: { id: string; title: string }[];
  settings: PilotSigners;
  documents: PilotRow[];
}
export interface PilotMember {
  id: string;
  uid?: number;
  name: string;
  group: string;
  course?: number;
  days: number;
  source: string;
  score: number | null;
  initial: number | null;
  role: number;
}
export interface PilotDoc extends Omit<PilotRow, "count" | "changes"> {
  can_edit_social?: boolean;
  directory: { uid: number; name: string; group: string }[];
  people: PilotMember[];
  removed: PilotMember[];
  history: { at: string; actor: string; text: string }[];
  signers: PilotSigners["signers"];
  meta: Record<string, string | number | null>;
  day?: string;
  attendance?: number;
  description: string | null;
}
export type PilotAction =
  | { action: "role"; person: string; role: number }
  | { action: "remove" | "restore"; person: string }
  | { action: "add"; uid: number }
  | { action: "guest"; person?: string; name: string; group: string }
  | { action: "rep"; person?: string; name: string; group: string; course: number }
  | { action: "details"; details: Record<string, unknown> }
  | { action: "social"; social: { team: string; posts: number } }
  | { action: "approve" | "return" | "review" | "sign" | "publish" | "unpublish" | "discard" };
