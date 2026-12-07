// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { richText } from "../utils/api/contract";
import { materialsApi } from "../utils/api/materials.api";
import { membershipApi } from "../utils/api/membership.api";
import { installMockTransport } from "./transport";

let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(() => {
  mock?.restore();
  mock = undefined;
});

it("applies block membership and audience to every way of opening a demo guide", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  const { state, legacyMaterialIds } = mock;
  const block = state.blocks[0];
  const guide = state.materials[0];
  const legacyId = [...legacyMaterialIds].find(([, materialId]) => materialId === guide.material_id)![0];
  const guideId = guide.material_id;
  const listed = async () => (await materialsApi.list()).items.some(material => material.material_id === guideId);
  const canOpen = async () => (await membershipApi.block(block.block_id)).capabilities.includes("read_guide");
  guide.draft_content = richText("Черновик для редакторов");

  expect(await canOpen()).toBe(true);
  expect(await listed()).toBe(true);
  expect(await materialsApi.resolveLegacyGuide(legacyId)).toMatchObject({ material_id: guideId });
  expect(await materialsApi.get(guideId)).not.toHaveProperty("draft_content");

  block.members = block.members.filter(member => member.user.user_id !== state.session.user_id);
  block.capabilities.push("read_guide");
  expect(await canOpen()).toBe(false);
  expect(await listed()).toBe(false);
  await expect(materialsApi.resolveLegacyGuide(legacyId)).rejects.toMatchObject({ status: 404 });
  await expect(materialsApi.get(guideId)).rejects.toMatchObject({ status: 404 });

  guide.audience = "everyone";
  expect(await canOpen()).toBe(true);
  expect(await listed()).toBe(true);
  const publicGuide = await materialsApi.get(guideId);
  expect(publicGuide.published_content).toEqual(guide.published_content);
  expect(publicGuide).not.toHaveProperty("draft_content");
  expect(publicGuide).not.toHaveProperty("source_content");
});

it("separates the broader leadership audience from permission to edit a block guide", async () => {
  mock = installMockTransport("hr", { delay: 0 });
  const { state } = mock;
  const guide = state.materials[0];
  const info = state.blocks[0];
  const guideId = guide.material_id;
  await expect(materialsApi.get(guideId)).rejects.toMatchObject({ status: 404 });

  guide.audience = "leadership";
  const visible = await materialsApi.get(guideId);
  expect(visible.capabilities).not.toContain("edit_material");
  expect(visible).not.toHaveProperty("draft_content");

  info.master!.deputy_user_ids.push(state.session.user_id);
  guide.published_content = null;
  const draft = await materialsApi.get(guideId);
  expect(draft.capabilities).toContain("edit_material");
  expect(draft.source_content).toEqual(guide.draft_content);
});

it("keeps an unpublished material available to its assigned editor", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  const { state } = mock;
  const material = state.materials[1];
  material.published_content = null;
  material.draft_content = richText("Текст до публикации");
  await expect(materialsApi.get(material.material_id)).rejects.toMatchObject({ status: 404 });
  material.editor_user_ids = [state.session.user_id];
  expect(await materialsApi.get(material.material_id)).toMatchObject({
    source_content: material.draft_content,
    capabilities: expect.arrayContaining(["edit_material"]),
  });
});
