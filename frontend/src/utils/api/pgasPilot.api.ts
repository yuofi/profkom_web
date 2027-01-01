import { api } from "./index";
import type { PilotDoc, PilotRow, PilotRegistry, PilotSigners, PilotAction } from "./types";
const base = "/pgas-pilot";
const url = (id: string) => base + "/" + encodeURIComponent(id);
const revisions = (rows: Pick<PilotRow, "id" | "revision">[]) => Object.fromEntries(rows.map((d) => [d.id, d.revision]));
export const pilotApi = {
  personal: async () => {
    type Entry = Pick<PilotRow, "id" | "title" | "kind" | "season" | "section" | "started">;
    return (await api.get<{
      documents: (Entry & { file: string })[];
      reviews: (Entry & { scope: string; due: string | null; status: "review" | "approved" })[];
    }>(base + "/personal")).data;
  },
  discard: async (rows: Pick<PilotRow, "id" | "revision">[]) => {
    const [first] = rows;
    await api.post(url(first.id), {
      action: "discard",
      revision: first.revision,
      documents: revisions(rows),
    });
  },
  registry: async (season: string) =>
    (await api.get<PilotRegistry>(base, { params: season ? { season } : {} })).data,
  start: async (season: string, keys: string[]) =>
    (await api.post<{ batch: string }>(base, { season, keys, confirm_live: true })).data,
  finishReviews: async (batch: string, rows: PilotRow[]) => {
    await api.post(base + "/finish-reviews", { batch, documents: revisions(rows) });
  },
  sign: async (rows: PilotRow[]) => {
    await api.post(base + "/sign", { documents: revisions(rows) });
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
