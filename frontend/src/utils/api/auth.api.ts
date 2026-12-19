import { isAxiosError } from "axios";
import { api } from "./index";
import { ApiError } from "./request";
import type { LoginIn, MeOut } from "./types";

async function login(data: LoginIn) {
    try {
        return await api.post<void>("/auth/browser/login", data);
    } catch (error) {
        if (isAxiosError(error) && error.response?.status === 429) {
            const headers = error.response.headers;
            const seconds = Number(headers["retry-after"] ?? headers["Retry-After"]);
            if (Number.isSafeInteger(seconds) && seconds > 0) {
                const wait = seconds < 60 ? `${seconds} с` : `${Math.ceil(seconds / 60)} мин`;
                throw new ApiError(`Слишком много попыток. Повторите вход через ${wait}.`, 429);
            }
        }
        throw error;
    }
}

export const authApi = {
    login,
    vkLogin: (data: { access_token: string; id_token?: string }) => api.post<void>("/auth/browser/vk", data),
    getMe: () => api.get<MeOut>("/profile/me"),
    changePassword: (data: { old_password: string; new_password: string }) => api.post("/auth/change-password", data),
    logout: () => api.post<void>("/auth/browser/logout"),
};
