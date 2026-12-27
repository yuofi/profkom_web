import { expect, it } from "vitest";
import { fileAccept, fileMetadata } from "./filePolicy";
it("accepts browser code MIME variants as sealed plain text", () => {
  for (const [name, type] of [["script.py", "text/x-python"], ["client.ts", "video/mp2t"], ["view.tsx", "text/typescript"], ["script.js", "application/javascript"], ["settings.json", "application/json"], ["notes.md", "text/markdown"], ["main.rs", ""], ["script.sh", "application/x-sh"]]) {
    expect(fileMetadata("task", { name, type, size: 15 })).toEqual({ name, mime_type: "text/plain", size_bytes: 15 });
    expect(fileAccept("task").split(",")).toContain(`.${name.split(".").at(-1)}`);
  }
});
it("offers HTML only for tasks and sends its original source as plain text", () => {
  const file = { name: "Макет.HTML", size: 15 };
  expect(fileAccept("task").split(",")).toContain(".html");
  for (const type of ["text/html", "text/plain", "", "application/octet-stream"]) {
    expect(fileMetadata("task", { ...file, type })).toEqual({
      name: file.name, size_bytes: file.size, mime_type: "text/plain",
    });
  }
  for (const kind of ["avatar", "block", "pgas", "material", "report", "assignment"]) {
    expect(fileAccept(kind).split(",")).not.toContain(".html");
    expect(() => fileMetadata(kind, { ...file, type: "text/html" })).toThrow();
  }
});
it("retains context restrictions and refuses executable document types and MIME mismatch", () => {
  for (const [kind, name, type] of [["avatar", "script.py", "text/x-python"], ["pgas", "settings.json", "application/json"], ["task", "page.html", "image/png"], ["task", "vector.svg", "image/svg+xml"], ["task", "script.py", "application/pdf"], ["task", "photo.png", "text/x-python"]]) {
    expect(() => fileMetadata(kind, { name, type, size: 15 })).toThrow();
  }
});
