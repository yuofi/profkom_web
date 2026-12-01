import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import Cookies from "js-cookie"
import { recordApiDiagnostic } from "../diagnostics";

// The existing disposable integration suite exercises the compatibility contract.
const testBearer = import.meta.env.MODE === "test" && import.meta.env.VITE_TEST_BEARER === "true";
const prefix = testBearer ? `${import.meta.env.VITE_BACKEND_URL}/api` : "/api";
let authGeneration = 0;
interface CustomAxiosRequestConfig extends InternalAxiosRequestConfig {
    _authGeneration?: number;
}

/** A read gives up after 20 s; a command waits 60 s, because a slow server may still commit
 *  it and the user must not repeat it blindly (GL-07). */
export const READ_TIMEOUT_MS = 20_000, WRITE_TIMEOUT_MS = 60_000;
export const api = axios.create({
    baseURL: prefix,
    timeout: READ_TIMEOUT_MS,
    withCredentials: true,
    headers: {
        'Content-Type': 'application/json'
    },
})

api.interceptors.response.use(response => {
    recordApiDiagnostic(response.config.method, response.config.url, response.status);
    return response;
}, (error: unknown) => {
    const failure = error as AxiosError;
    recordApiDiagnostic(failure.config?.method, failure.config?.url, failure.response?.status ?? null);
    return Promise.reject(error);
});

/** A file read (responseType "blob") gets its refusal as bytes too: the API's JSON detail is
 *  read back so the error has its code; any other body (a proxy's page) becomes its text. */
api.interceptors.response.use(undefined, async (error: unknown) => {
    const response = (error as AxiosError).response;
    if (response && typeof Blob !== "undefined" && response.data instanceof Blob) {
        try {
            const body = await response.data.text();
            try { response.data = JSON.parse(body); } catch { response.data = body; }
        } catch { /* unreadable: stays a blob */ }
    }
    return Promise.reject(error);
});

api.interceptors.request.use(
    (config) => {
        const tagged = config as CustomAxiosRequestConfig;
        tagged._authGeneration ??= authGeneration;
        if (tagged._authGeneration !== authGeneration)
            throw new axios.CanceledError("Сессия изменилась", config);
        const unsafe = !["get", "head", "options"].includes((config.method ?? "get").toLowerCase());
        if (unsafe)
            config.timeout = Math.max(config.timeout ?? 0, WRITE_TIMEOUT_MS);
        const path = config.url ?? "";
        if (testBearer && !path.startsWith("/auth/browser/")) {
            const token = Cookies.get("access_token");
            if (token) {
                config.headers.Authorization = `Bearer ${token}`;
                return config;
            }
        }
        // Signed uploads use a separate Axios call with no session headers.
        if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\"))
            throw new axios.CanceledError("Недопустимый адрес API", config);
        if (unsafe) config.headers.set("X-Profkom-Request", "browser");
        if (sessionContext) config.headers.set("X-Session-Context", sessionContext);
        return config;
    },
    (error: unknown) => { throw error; },
    { synchronous: true },
);

/** An address the API gave (/api/files/<id>/content) on the API's own origin: the
 * browser loads it with the session cookie, and the server checks it every time. */
export function apiUrl<T extends string | undefined>(url: T): T {
    return (url?.startsWith("/api/") ? `${api.defaults.baseURL}${url.slice("/api".length)}` : url) as T;
}

let sessionContext: string | null = null;

export function confirmSessionContext(context: string | null | undefined) {
    sessionContext = context ?? null;
}

type AccessListener = (sessionChanged: boolean) => void;
let accessListener: AccessListener | null = null;
export function onAccessChange(listener: AccessListener) {
    accessListener = listener;
    return () => { if (accessListener === listener) accessListener = null; };
}

export function beginAuthTransition() {
    return ++authGeneration;
}

export const authSessionGeneration = () => authGeneration;

api.interceptors.response.use(
    (response) => {
        if ((response.config as CustomAxiosRequestConfig)._authGeneration !== authGeneration)
            throw new axios.CanceledError("Сессия изменилась", response.config);
        return response;
    },
    (error: AxiosError<{ detail?: { code?: string } }>) => {
        const config = error.config as CustomAxiosRequestConfig | undefined;
        if (config?._authGeneration !== undefined && config._authGeneration !== authGeneration)
            return Promise.reject(new axios.CanceledError("Сессия изменилась", config));
        const status = error.response?.status;
        const url = config?.url;
        const sessionChanged = status === 409 && error.response?.data?.detail?.code === "session_changed";
        if (sessionChanged) accessListener?.(true);
        else if (url && url !== "/session" && !url.startsWith("/auth/") && [401, 403, 404].includes(status ?? 0))
            accessListener?.(status === 401);
        return Promise.reject(error);
    },
);
