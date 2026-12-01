import { api } from "../utils/api";
import { authApi as browserAuth } from "../utils/api/auth.api";
import type { LoginIn, TokenPair, UserIn } from "../utils/api/types";

/** Token-pair calls for the disposable integration API only. */
export const authApi = {
  ...browserAuth,
  login: (data: LoginIn) => api.post<TokenPair>("/auth/login", data),
  register: (data: UserIn) => api.post<TokenPair>("/auth/register", data),
  logout: () => api.post("/auth/logout"),
};
