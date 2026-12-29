import { api } from "./index";
import type { ProfileUpdate, UserOut } from "./types";

export const contactsApi = {
  update: async (userId: number, data: ProfileUpdate): Promise<UserOut> => {
    const response = await api.patch<UserOut>(`/profile/${userId}`, data);
    return response.data;
  },
};
