import { api } from "./index";
import type { ContactSummary, ProfileUpdate, UserOut } from "./types";

// Historical event pages may still read roles from an older backend.
type LegacySummary = ContactSummary & { events_roles?: string };

export const contactsApi = {
  getAll: async (): Promise<LegacySummary[]> => {
    const response = await api.get<LegacySummary[]>("/contacts");
    return response.data;
  },

  update: async (userId: number, data: ProfileUpdate): Promise<UserOut> => {
    const response = await api.patch<UserOut>(`/profile/${userId}`, data);
    return response.data;
  },
};
