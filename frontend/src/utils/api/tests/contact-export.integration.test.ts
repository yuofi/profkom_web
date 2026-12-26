// @vitest-environment jsdom
import { expect, it } from "vitest";
import { liveLogin, liveParticipant } from "../../../test/liveApi";
import { directoryApi } from "../directory.api";
import { profileFeaturesApi } from "../profileFeatures.api";
import { workspaceApi } from "../workspace.api";
import { wireIssues } from "../../../test/wireContract";

it("keeps gender out of contact lists and exports the exact selected users through the live API", async () => {
  const person = await liveParticipant("export");
  try {
    await liveLogin(person.email);
    const editor = await profileFeaturesApi.editor();
    expect(editor.contact.gender).toBe("male");
    const updated = await profileFeaturesApi.saveEditor(editor, { gender: "female" }, null);
    expect(updated.contact.gender).toBe("female");
    const people = await directoryApi.search({ q: person.email, gender: "female" });
    expect(people.map(p => p.user_id)).toEqual([person.user_id]);
    expect(people[0]).not.toHaveProperty("gender");
    expect(await directoryApi.search({ q: person.email, gender: "unspecified" })).toEqual([]);
    const controller = new AbortController();
    const column = await directoryApi.copyColumn([person.user_id], "email", controller.signal);
    expect(column.values).toEqual([person.email]);
    expect((await directoryApi.copyColumn([person.user_id], "vk", controller.signal)).values).toEqual(["@id123"]);
    expect((await directoryApi.copyColumn([person.user_id], "tg", controller.signal)).values).toEqual(["@profkom_test"]);
    const file = await directoryApi.exportContacts([person.user_id], ["name", "tg", "vk"], controller.signal);
    expect(file.size).toBeGreaterThan(100);
    expect(file.type).toContain("spreadsheetml");
    expect(wireIssues("Participation", await workspaceApi.participation())).toEqual([]);
  } finally { await liveLogin(); }
});
