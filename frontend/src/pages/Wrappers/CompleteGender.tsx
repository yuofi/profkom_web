import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useModalDialog } from "../../components/Workspace/useModalDialog";
import { genderChoices, genderField } from "../../utils/contactFields";
import { profileFeaturesApi } from "../../utils/api/profileFeatures.api";
import { userMessage } from "../../utils/api/messages";
import { useLogout } from "../../utils/hooks/useLogout";
import { useSession } from "../../utils/session";
import ws from "../../components/Workspace/Workspace.module.css";
import s from "./wrappers.module.css";

/** Keep the requested page (and any draft) mounted while an older profile is completed. */
export default function CompleteGender() {
  const { session } = useSession();
  const client = useQueryClient();
  const dialog = useModalDialog();
  const heading = useId();
  const [choice, setChoice] = useState("");
  const exit = useLogout();
  const save = useMutation({
    mutationFn: async () => {
      const gender = genderField.parse(choice);
      const current = await profileFeaturesApi.editor();
      if (current.contact.user_id !== session?.user_id) throw new Error("Сессия изменилась");
      // A choice made in another tab takes precedence over this older prompt.
      if (current.contact.gender !== "unspecified") return current;
      return profileFeaturesApi.saveEditor(current, { gender }, null);
    },
    onSuccess: async () => {
      await Promise.all(["currentUser", "profileEditor", "contacts"].map(key =>
        client.invalidateQueries({ queryKey: [key] }, { throwOnError: key === "currentUser" })));
    },
  });
  const busy = save.isPending || exit.busy;
  return <dialog ref={dialog} className={s.completion} aria-labelledby={heading} onCancel={event => event.preventDefault()}>
    <form onSubmit={event => { event.preventDefault(); if (!busy && choice) save.mutate(); }}>
      <h2 id={heading}>Дополните профиль</h2>
      <p>Укажите пол, чтобы вас могли найти по фильтру в контактах. Выбор можно изменить в профиле.</p>
      <fieldset disabled={busy}>
        <legend>Пол</legend>
        {genderChoices.map(({ value, label }) => <label key={value}>
          <input type="radio" name="gender" value={value} required checked={choice === value}
            onChange={() => setChoice(value)} />{label}
        </label>)}
      </fieldset>
      {save.isError && <p role="alert">{userMessage(save.error)}</p>}
      {exit.error && <p role="alert">{exit.error}</p>}
      <footer>
        <button type="button" className={ws.button} disabled={busy} onClick={() => void exit.logout()}>Выйти</button>
        <button className={`${ws.button} ${ws.primary}`} type="submit" disabled={!choice || busy}>
          {save.isPending ? "Сохраняем…" : "Продолжить"}
        </button>
      </footer>
    </form>
  </dialog>;
}
