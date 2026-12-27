import { expect, it } from "vitest";
import { guideCollection } from "./guideCollection";
import { KKR_GUIDE_MATERIAL_ID, PARTICIPANT_GUIDE_MATERIAL_ID, TRACKER_GUIDE_MATERIAL_ID } from "../components/Workspace/siteTourLaunch";

it("awards the site badge once for reading or completing the tour, in the mock session only", () => {
  const update = guideCollection();
  expect(update({kind:"visit"}).earned.start).toBeUndefined();
  expect(update({kind:"tour"}).visible[0]).toBe("start");
  expect(update({kind:"read", value:PARTICIPANT_GUIDE_MATERIAL_ID}).visible.filter(key => key === "start")).toHaveLength(1);
  expect(update({kind:"read", value:TRACKER_GUIDE_MATERIAL_ID}).earned.excellent).toBeUndefined();
  expect(update({kind:"read", value:KKR_GUIDE_MATERIAL_ID}).earned.excellent).toBeTruthy();
  expect(guideCollection()({kind:"visit"}).earned.start).toBeUndefined();
});

it("keeps hidden badges earned, restores them and preserves the shelf order", () => {
  const update = guideCollection();
  const order = update({kind:"visit"}).visible.reverse();
  expect(order).toHaveLength(10);
  update({kind:"reorder", order});
  expect(update({kind:"visit"}).visible).toEqual(order);
  const hidden = update({kind:"hide", value:order[0]});
  expect(hidden.visible).toEqual(order.slice(1));
  expect(hidden.earned[order[0]]).toBeTruthy();
  expect(update({kind:"show", value:order[0]}).visible).toEqual(order);
});
