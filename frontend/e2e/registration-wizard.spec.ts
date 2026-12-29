import { test, expect } from "./fixtures";
import { createFixtures } from "../src/mocks/fixtures";

test("registration C validates each step, keeps the draft and saves only once", async ({ page, baseURL, external }, info) => {
  const f = createFixtures("pending");
  f.registration.fields = { ...f.registration.fields, surname:"Петрова", name:"Анна", patronymic:null, no_patronymic:false, gender:"unspecified", group_number:"", funding:null, residence:"", phone:"", email:"anna@example.com", tg:"", vk:"" };
  const writes: Record<string, unknown>[] = [], errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.context().addCookies([{ name:"access_token",value:"synthetic-registration-preview",url:baseURL! }]);
  await page.route(/\/api\//, async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, "");
    if (path === "/registrations/me" && route.request().method() === "PATCH") {
      const body=route.request().postDataJSON();writes.push(body);
      f.registration={ ...f.registration,fields:body.fields,revision:f.registration.revision+1 };
      return route.fulfill({ json:f.registration });
    }
    const data: Record<string,unknown> = { "/session":f.session,"/profile/me":f.profile,"/registrations/me":f.registration,"/notifications/unread-count":{count:0} };
    return route.fulfill({ json:data[path] ?? {items:[],next_cursor:null} });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", {name:"Давайте знакомиться"})).toBeVisible();
  const forward=page.getByRole("button",{name:"Продолжить →",exact:true});
  await page.locator('[name="surname"]').fill("");
  await page.locator('[name="name"]').fill("");
  await page.locator('form').first().press("Control+s");
  await expect(page.locator('[name="surname"]')).toBeFocused();
  await page.locator('[name="name"]').fill("Анна");
  await expect(page.locator('[name="name"]')).toBeFocused();
  await page.locator('[name="surname"]').fill("Петрова");
  await forward.click();
  await expect(page.locator('[name="patronymic"]')).toBeFocused();
  await expect(page.getByText("Шаг 1 из 3")).toBeVisible();
  await expect(page.locator('[name="gender"]')).toHaveValue("");
  await page.locator('[name="gender"]').selectOption("female");
  await page.locator('[name="patronymic"]').fill("Тестовна");
  await page.getByRole("checkbox",{name:"У меня нет отчества",exact:true}).check();
  await expect(page.locator('[name="patronymic"]')).toBeDisabled();
  await expect(page.locator('[name="patronymic"]')).toHaveValue("");
  await page.screenshot({path:info.outputPath("registration-c-personal.png"),fullPage:true});
  await forward.click();
  await page.locator('[name="group_number"]').fill("321");
  await page.locator('[name="funding"]').selectOption("budget");
  await page.locator('[name="residence"]').fill("Москва, общежитие");
  await page.getByRole("button",{name:"Назад",exact:true}).click();
  await expect(page.locator('[name="surname"]')).toHaveValue("Петрова");
  await expect(page.locator('[name="gender"]')).toHaveValue("female");
  await expect(page.getByRole("checkbox",{name:"У меня нет отчества",exact:true})).toBeChecked();
  await forward.click();
  // The step heading takes focus on the next animation frame, before keyboard input.
  await expect(page.getByRole("heading", { name: "Учёба", exact: true })).toBeFocused();
  await expect(page.locator('[name="residence"]')).toHaveValue("Москва, общежитие");
  // Enter advances without sending the unfinished application.
  await page.locator('[name="residence"]').press("Enter");
  await expect(page.getByText("Шаг 3 из 3")).toBeVisible();
  expect(writes).toHaveLength(0);
  await page.locator('[name="phone"]').fill("+79990000000");
  await page.locator('[name="tg"]').fill("@anna_test");
  await page.locator('[name="vk"]').fill("id123");
  await page.screenshot({path:info.outputPath("registration-c-contacts.png"),fullPage:true});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(0);
  await page.getByRole("button",{name:"Сохранить сведения",exact:true}).click();
  await expect(page.getByText("Изменения сохранены",{exact:true})).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0].expected_revision).toBe(1);
  expect(writes[0].fields).toMatchObject({surname:"Петрова",patronymic:null,no_patronymic:true,gender:"female",group_number:"321",funding:"budget",residence:"Москва, общежитие"});
  expect(errors).toEqual([]);expect(external).toEqual([]);
});

test("an existing member completes the missing field once on the requested page", async ({ page, external }, info) => {
  const account = createFixtures("organizer");
  account.profile.gender = "unspecified";
  const updates: unknown[] = [];
  const empty = { items: [], next_cursor: null };
  await page.route(/\/api\//, async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, "");
    if (path === "/profile/me/editor" && route.request().method() === "PATCH") {
      const { profile } = route.request().postDataJSON();
      updates.push(profile);
      account.profile.gender = profile.gender;
    }
    const responses: Record<string, unknown> = {
      "/session": { ...account.session, site_tour_pending: false },
      "/profile/me": account.profile,
      "/profile/me/editor": { contact: account.profile, revision: 1 + updates.length, fingerprint: "a".repeat(64) },
      "/contacts": [], "/blocks": [], "/notifications/unread-count": { count: 0 },
      "/leadership": { chair: null, deputies: [], revision: 1, capabilities: [] },
    };
    return route.fulfill({ json: responses[path] ?? empty });
  });
  await page.goto("/contacts");
  const prompt = page.getByRole("dialog", { name: "Дополните профиль" });
  await expect(prompt).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(prompt).toBeVisible();
  const next = prompt.getByRole("button", { name: "Продолжить" });
  await expect(next).toBeDisabled();
  await prompt.getByLabel("Женский", { exact: true }).check();
  await expect(next).toBeEnabled();
  expect(await prompt.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({path:info.outputPath("complete-profile.png"), animations:"disabled"});
  await next.click();
  await expect(prompt).toBeHidden();
  await expect(page).toHaveURL(/\/contacts$/);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Контактная информация", exact: true })).toBeVisible();
  await expect(prompt).toBeHidden();
  expect(updates).toEqual([{ gender: "female" }]);
  expect(external).toEqual([]);
});
