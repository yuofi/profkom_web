import { useState } from "react";
import { createPortal } from "react-dom";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { UserChip } from "../../components/Workspace/UserChip";
import { Glyph, Loading } from "../../components/Workspace/WorkspaceUI";
import { UnsavedChangesScope } from "../../components/Workspace/UnsavedChanges";
import { ids } from "../../components/Workspace/formValues";
import { eventsApi } from "../../utils/api/events.api";
import type { Leader, UserRef } from "../../utils/api/contract";
import { can } from "../../utils/session";
import { usePeopleOptions, useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import s from "../../components/Workspace/Workspace.module.css";
import e from "./EventEditor.module.css";

/** Block deputies must already be members. Event leaders may select other active accounts. */
export function DeputiesForm({ leader, members, onSaved }: { leader: Leader; members?: UserRef[]; onSaved?: () => void }) {
  const people = usePeopleOptions({ includeNonMembers: true, enabled: !members }),
    { perform, refresh } = useWorkspaceActions();
  if (!members && people.isLoading) return <Loading />;
  const options = members
    ? members.filter(user => user.user_id !== null)
        .map(user => ({ value: String(user.user_id), label: user.display_name, user }))
    : people.options;
  return (
    <ActionForm
      revision={leader.revision}
      changeRequired={["users"]}
      fields={[
        {
          name: "users",
          label: "До двух заместителей",
          type: "multi",
          value: leader.deputy_user_ids.map(String),
          options: options.filter((p) => p.value !== String(leader.user.user_id)),
        },
      ]}
      onSubmit={async (values, revision) => {
        const saved = await perform(() =>
          eventsApi.deputies(leader.role_assignment_id, ids(values, "users"), {
            expected_revision: revision!,
          }),
        );
        onSaved?.();
        return saved;
      }}
      onConflict={refresh}
    />
  );
}
/** One row per leader: the leader, that leader's «Заместители» and, with `editable`, the pencil
 *  of those deputies at the row's end. The event, subevent and block pages share it (D-04, D-05). */
export function Leaders({ leaders, editable = true }: { leaders: Leader[]; editable?: boolean }) {
  // Deputies arrive as user references with include_deputies (PF-13); the directory is read
  // only for a leader answered without them, e.g. a block master.
  const lookup = leaders.some(
    (leader) =>
      leader.deputy_user_ids.length > 0 &&
      leader.deputies?.length !== leader.deputy_user_ids.length,
  );
  const people = usePeopleOptions({ includeNonMembers: true, enabled: lookup });
  const [editing, setEditing] = useState<string | null>(null);
  const edited = leaders.find(
    (leader) => leader.role_assignment_id === editing && can(leader, "manage_deputies"),
  );
  return (
    <>
      {!leaders.length && <span className={s.muted}>Руководители пока не назначены</span>}
      {leaders.length > 0 && (
        <ul className={`${s.list} ${e.leaderRows}`}>
          {leaders.map((leader) => {
            const manage = editable && can(leader, "manage_deputies");
            return (
              <li key={leader.role_assignment_id} className={e.leaderRow}>
                <UserChip user={leader.user} />
                {(leader.deputy_user_ids.length > 0 || manage) && (
                  <div className={e.deputies}>
                    <small>Заместители:</small>
                    {leader.deputy_user_ids.map((id, index) => {
                      const user =
                        leader.deputies?.length === leader.deputy_user_ids.length
                          ? leader.deputies[index]
                          : people.options.find((person) => person.value === String(id))?.user;
                      return user ? (
                        <UserChip key={id} user={user} />
                      ) : (
                        <span key={id} className={s.muted}>
                          Участник #{id}
                        </span>
                      );
                    })}
                    {!leader.deputy_user_ids.length && (
                      <span className={s.muted}>не назначены</span>
                    )}
                  </div>
                )}
                {manage && (
                  <button
                    type="button"
                    className={e.iconButton}
                    aria-label={`Изменить заместителей: ${leader.user.display_name}`}
                    onClick={() => setEditing(leader.role_assignment_id)}
                  >
                    <Glyph name="edit" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {/* The dialog leaves the list row, so the row's button styles do not reach the form. */}
      {edited &&
        createPortal(
          <UnsavedChangesScope>
            <TrackerTaskDialog title="Заместители" onClose={() => setEditing(null)}>
              <p className={s.muted}>Руководитель: {edited.user.display_name}</p>
              <DeputiesForm leader={edited} onSaved={() => setEditing(null)} />
            </TrackerTaskDialog>
          </UnsavedChangesScope>,
          document.body,
        )}
    </>
  );
}
