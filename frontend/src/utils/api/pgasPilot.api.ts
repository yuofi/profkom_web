import { api } from "./index";
import type { PilotDoc, PilotRow, PilotRegistry, PilotSigners, PilotAction } from "./types";
const base = "/pgas-pilot";
const url = (id: string) => base + "/" + encodeURIComponent(id);
export const pilotApi = {
  personal: async (uid: string) =>
    (
      await api.get<{ people: PilotDoc["directory"]; documents: Pick<PilotRow, "file" | "title" | "id">[] }>(
        base + "/personal",
        { params: uid ? { uid } : {} },
      )
    ).data,
  discard: async (d: PilotRow) => {
    await api.post(url(d.id), { action: "discard", revision: d.revision });
  },
  registry: async (season: string) =>
    (await api.get<PilotRegistry>(base, { params: season ? { season } : {} })).data,
  start: async (season: string, keys: string[]) =>
    (await api.post<{ batch: string }>(base, { season, keys })).data,
  sign: async (rows: PilotRow[]) => {
    await api.post(base + "/sign", { documents: Object.fromEntries(rows.map((d) => [d.id, d.revision])) });
  },
  signers: async (data: PilotSigners) => {
    await api.put(base + "/signers", data);
  },
  detail: async (id: string) => (await api.get<PilotDoc>(url(id))).data,
  change: async (d: PilotDoc, action: PilotAction) => {
    await api.post(url(d.id), { revision: d.revision, ...action });
  },
  upload: async (d: Pick<PilotRow, "id" | "revision">, file: File, publish = false) => {
    await api.put(url(d.id) + "/file", file, {
      params: { revision: d.revision, publish },
      headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(file.name) },
    });
  },
  download: async (d: Pick<PilotDoc, "id" | "title" | "file">, type: "file" | "docx") => {
    const result = await api.get<Blob>(url(d.id) + "/" + type, { responseType: "blob" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(result.data);
    link.download = type === "file" ? d.file! : "ПГАС — " + d.title + ".docx";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  },
};
