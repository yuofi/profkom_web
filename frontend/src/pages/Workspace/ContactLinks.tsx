import { Glyph } from "../../components/Workspace/WorkspaceUI";
import { parseProfileUrl } from "../../utils/parsing";
import d from "./DirectoryCards.module.css";
import s from "../../components/Workspace/Workspace.module.css";

export function ContactLinks({
  email,
  phone,
  tg,
  vk,
}: {
  email?: string;
  phone?: string;
  tg: string;
  vk: string;
}) {
  return (
    <div className={s.contactLinks}>
      {email && <a href={`mailto:${email}`}><Glyph name="mail" />{email}</a>}
      {phone && <a href={`tel:${phone.replace(/[^+\d]/g, "")}`}><Glyph name="call" />{phone}</a>}
      {tg && (
        <a
          href={parseProfileUrl(tg, "t.me")}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Glyph name="send" />
          Telegram
        </a>
      )}
      {vk && (
        <a
          href={parseProfileUrl(vk, "vk.com")}
          target="_blank"
          rel="noopener noreferrer"
        >
          <span className={d.vkIcon} aria-hidden="true" />
          VK
        </a>
      )}
    </div>
  );
}
