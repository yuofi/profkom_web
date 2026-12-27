// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtures } from "../../mocks/fixtures";
import { BlockSettingsAction } from "../../pages/Workspace/BlockSettings";
import { change, field, mountWorkspace, pick, submit, waitForPage } from "../../test/workspace";
import type { Block } from "../../utils/api/contract";
import { membershipApi } from "../../utils/api/membership.api";
import { ActionForm } from "./ActionForm";
import { RegistrationForm } from "./RegistrationForm";
import { UnsavedChangesContext, type Entry } from "./unsavedChangesHooks";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async () => {
  await page?.cleanup();
  page = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const name = { name: "name", label: "Название", value: "IT", required: true };
const reason = { name: "reason", label: "Причина" };
const form = () => page!.container.querySelector("form")!;
const saveButton = () => form().querySelector<HTMLButtonElement>('button[type="submit"]')!;

async function click(label: string) {
  const button = [...page!.container.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === label,
  );
  if (!button) throw Error(`Missing button: ${label}`);
  await act(async () => button.click());
}

async function shortcut(target: HTMLElement, modifier: "ctrlKey" | "metaKey" = "ctrlKey") {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    code: "KeyS",
    key: "ы",
    [modifier]: true,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
}

it.each(["ctrlKey", "metaKey"] as const)(
  "block rename with %s+S needs a different name",
  async (key) => {
    const block: Block = {
      ...createFixtures("chair").blocks[0],
      capabilities: ["rename_block"],
      name: "IT",
      revision: 11,
    };
    const update = vi.spyOn(membershipApi, "updateBlock").mockResolvedValue({
      ...block,
      name: "IT 2",
      revision: 12,
    });
    page = await mountWorkspace(<BlockSettingsAction block={block} />);
    await click("Настройки блока");
    const input = field(form(), "name");
    expect(saveButton().disabled).toBe(true);
    await shortcut(input, key);
    expect(update).not.toHaveBeenCalled();
    await change(input, "IT 2");
    expect(saveButton().disabled).toBe(false);
    await shortcut(input, key);
    await waitForPage(page);
    expect(update).toHaveBeenCalledExactlyOnceWith(block.block_id, {
      name: "IT 2",
      expected_revision: 11,
    });
  },
);

it("a reason alone cannot save a correction, even when leaving the editor", async () => {
  const save = vi.fn(async () => {});
  const update = vi.fn<(_id: string, entry: Entry) => void>();
  const guard = { update, remove: vi.fn(), leave: vi.fn(), navigate: vi.fn() };
  page = await mountWorkspace(
    <UnsavedChangesContext.Provider value={guard}>
      <ActionForm
        fields={[name, reason]}
        changeRequired={(values) => values.name}
        onSubmit={save}
      />
    </UnsavedChangesContext.Provider>,
  );
  const draft = () => update.mock.lastCall![1];
  await change(field(form(), "reason"), "Уточнение");
  expect(draft().dirty).toBe(true);
  expect(saveButton().disabled).toBe(true);
  let saved: boolean | undefined;
  await act(async () => {
    saved = await draft().save?.();
  });
  expect(saved).not.toBe(true);
  expect(save).not.toHaveBeenCalled();
  expect(field(form(), "reason").value).toBe("Уточнение");
  await change(field(form(), "name"), "IT 2");
  await act(async () => {
    saved = await draft().save?.();
  });
  expect(saved).toBe(true);
  expect(save).toHaveBeenCalledExactlyOnceWith({ name: "IT 2", reason: "Уточнение" }, undefined);
});

it.each([
  { disabled: true },
  { submitDisabled: true },
  { externalBusy: true },
  { changeRequired: ["name"] },
])("neither shortcut nor direct submit bypasses %o", async (flags) => {
  const save = vi.fn(async () => {});
  page = await mountWorkspace(<ActionForm fields={[name]} onSubmit={save} {...flags} />);
  expect(saveButton().matches(":disabled")).toBe(true);
  await shortcut(form());
  expect(save).not.toHaveBeenCalled();
  await submit(form());
  expect(save).not.toHaveBeenCalled();
});

it.each([{ variant: "danger" as const }, { allowExitSave: false }])(
  "an explicit command with %o still needs its button",
  async (flags) => {
    const save = vi.fn(async () => {});
    page = await mountWorkspace(<ActionForm fields={[name]} onSubmit={save} {...flags} />);
    await shortcut(form());
    expect(save).not.toHaveBeenCalled();
    await click("Сохранить");
    expect(save).toHaveBeenCalledTimes(1);
  },
);

it("a template alone counts as a change until it is saved", async () => {
  const save = vi.fn(async () => {});
  function Editor() {
    const [template, setTemplate] = useState("");
    return (
      <ActionForm
        fields={[name]}
        changeRequired={["name"]}
        externalState={template}
        onSubmit={save}
      >
        <button type="button" onClick={() => setTemplate("template")}>
          Подставить
        </button>
      </ActionForm>
    );
  }
  page = await mountWorkspace(<Editor />);
  await click("Подставить");
  await shortcut(form());
  expect(save).toHaveBeenCalledTimes(1);
  expect(saveButton().disabled).toBe(true);
  await shortcut(form());
  expect(save).toHaveBeenCalledTimes(1);
});

it("an unchanged draft can advance steps, but only a real change enables a full save", async () => {
  const save = vi.fn(async () => {});
  page = await mountWorkspace(
    <ActionForm
      fields={[name, reason]}
      changeRequired={["name"]}
      onSubmit={save}
      steps={[
        { title: "Блок", fields: ["name"] },
        { title: "Причина", fields: ["reason"] },
      ]}
    />,
  );
  expect(saveButton().disabled).toBe(false);
  await shortcut(form());
  expect(save).not.toHaveBeenCalled();
  await submit(form());
  expect(field(form(), "reason")).toBeDefined();
  expect(saveButton().disabled).toBe(true);
  await click("Назад");
  await change(field(form(), "name"), "IT 2");
  await shortcut(form());
  expect(save).toHaveBeenCalledExactlyOnceWith({ name: "IT 2", reason: "" }, undefined);
});

it("returning to the study step never steals focus from a field chosen before the next frame", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
  const nextFrame = () =>
    act(async () => {
      for (const frame of frames.splice(0)) frame(0);
    });
  const { registration } = createFixtures("pending");
  registration.fields = {
    ...registration.fields,
    gender: "female",
    patronymic: null,
    no_patronymic: true,
    group_number: "321",
    funding: "budget",
    residence: "Москва",
  };
  const save = vi.spyOn(membershipApi, "updateRegistration").mockResolvedValue(registration);
  page = await mountWorkspace(<RegistrationForm application={registration} />, { role: "pending" });
  await click("Продолжить →");
  await nextFrame();
  expect(document.activeElement).toBe(form().querySelector("h2"));
  await change(field(form(), "residence"), "Москва, общежитие");
  await click("Назад");
  await nextFrame();
  expect(document.activeElement?.textContent).toBe("Личные данные");
  await click("Продолжить →");
  const input = field(form(), "residence");
  expect(input.value).toBe("Москва, общежитие");
  await act(async () => input.focus());
  await nextFrame();
  expect(document.activeElement).toBe(input);
  await submit(form());
  await nextFrame();
  expect(document.activeElement?.textContent).toBe("Контакты");
  expect(save).not.toHaveBeenCalled();
});

it.each(["command", "removal"])(
  "confirmation of %s waits for submit prerequisites",
  async (kind) => {
    const save = vi.fn(async () => {});
    const command = kind === "command";
    const label = command ? "Подтвердить" : "Снять и сохранить";
    function Editor() {
      const [waiting, setWaiting] = useState(false);
      return (
        <>
          <button onClick={() => setWaiting(!waiting)}>Загрузка</button>
          <ActionForm
            fields={
              command
                ? [name]
                : [
                    {
                      type: "multi",
                      name: "users",
                      value: ["1"],
                      label: "Заместители",
                      options: [{ value: "1", label: "Иван" }],
                    },
                  ]
            }
            submitDisabled={waiting}
            onSubmit={save}
            confirm={command ? { label, text: "Сохранить?" } : undefined}
          />
        </>
      );
    }
    page = await mountWorkspace(<Editor />);
    if (!command) await pick(form(), "users", "1", false);
    await submit(form());
    expect(saveButton().disabled).toBe(true);
    await shortcut(form());
    expect(save).not.toHaveBeenCalled();
    await click("Загрузка");
    await click(label);
    expect(save).not.toHaveBeenCalled();
    await click("Загрузка");
    await click(label);
    expect(save).toHaveBeenCalledTimes(1);
  },
);

it("a foreign revision requires acknowledgement before saving the draft with a shortcut", async () => {
  const save = vi.fn(async () => {});
  function Editor() {
    const [revision, setRevision] = useState(1);
    return (
      <>
        <button onClick={() => setRevision(2)}>Чужое изменение</button>
        <ActionForm fields={[name]} revision={revision} onConflict={vi.fn()} onSubmit={save} />
      </>
    );
  }
  page = await mountWorkspace(<Editor />);
  await change(field(form(), "name"), "IT 2");
  await click("Чужое изменение");
  await shortcut(form());
  expect(save).not.toHaveBeenCalled();
  await click("Сохранить мой ввод с обновлённой версией");
  await shortcut(form());
  expect(save).toHaveBeenCalledExactlyOnceWith({ name: "IT 2" }, 2);
});
