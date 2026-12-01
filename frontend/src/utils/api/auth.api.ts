import { api } from "./index";
import type { LoginIn, MeOut } from "./types";

export const authApi = {
    login: (data: LoginIn) => api.post<void>("/auth/browser/login", data),
    vkLogin: (data: { access_token: string; id_token?: string }) => api.post<void>("/auth/browser/vk", data),
    getMe: () => api.get<MeOut>("/profile/me"),
    changePassword: (data: { old_password: string; new_password: string }) => api.post("/auth/change-password", data),
    logout: () => api.post<void>("/auth/browser/logout"),
};
