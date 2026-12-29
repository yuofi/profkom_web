import styles from "./ProfileBadge.module.css";
import type { ContactInfoOut } from "../../utils/api/types";
import { ProfileChip } from "./ProfileChip";
import { Avatar } from "../Avatar/Avatar";
import VKIcon from "../../assets/vk.svg?react";
import TelegramIcon from "../../assets/telegram.svg?react";
import { parseProfileUrl } from "../../utils/parsing";
import { personName } from "../../utils/personName";

export const ProfileBadge = ({ user }: { user: ContactInfoOut | null }) => {
  if (!user) return null;
  const { name, surname, patronymic } = user;

  return (
    <div className={styles.card}>
      <Avatar
        src={user.photo_url}
        size={140}
        name={personName(user)}
        className={styles.avatarOverride}
      />

      {/* Имя и группа */}
      <div className={styles.info}>
        <h2 className={styles.name}>
          {surname} {name}
          <br />
          {patronymic}
        </h2>
        <p className={styles.group}>
          {user.group_number} {user.budget ? "(Бюджет)" : "(Контракт)"}
        </p>
      </div>

      {/* Соцсети и баллы */}
      <div className={styles.creditsRow}>
        <div className={styles.socials}>
          {user.vk && (
            <a
              href={parseProfileUrl(user.vk, "vk.com")}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="VK"
              title="VK"
              style={{ textDecoration: "none" }}
            >
              <ProfileChip
                variant="highlighted"
                customIcon={<VKIcon width={24} height={24} />}
              ></ProfileChip>
            </a>
          )}
          {user.tg && (
            <a
              href={parseProfileUrl(user.tg, "t.me")}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Telegram"
              title="Telegram"
              style={{ textDecoration: "none" }} // чтобы не было стандартного подчеркивания ссылок
            >
              <ProfileChip
                variant="highlighted"
                customIcon={<TelegramIcon width={24} height={24} />}
              ></ProfileChip>
            </a>
          )}
        </div>
      </div>

      {/* Полоса-разделитель */}
      <div className={styles.divider} />

      {/* Контакты */}
      <div className={styles.contacts}>
        {user.phone && (/\d/.test(user.phone) ? (
          <a className={styles.contactLink} href={`tel:${user.phone.replace(/[^+\d]/g, "")}`} aria-label={`Позвонить: ${user.phone}`}>
            <ProfileChip variant="iconBg" label="телефон" iconName="call">
              {user.phone}
            </ProfileChip>
          </a>
        ) : (
          // An old phone without digits has nothing to call: it stays plain text.
          <ProfileChip variant="iconBg" label="телефон" iconName="call">
            {user.phone}
          </ProfileChip>
        ))}
        {user.email ? (
          <a className={styles.contactLink} href={`mailto:${user.email}`} aria-label={`Написать: ${user.email}`}>
            <ProfileChip variant="iconBg" label="почта" iconName="mail">
              {user.email}
            </ProfileChip>
          </a>
        ) : (
          <ProfileChip variant="iconBg" label="почта" iconName="mail">
            {user.email}
          </ProfileChip>
        )}
        {user.location && (
          <ProfileChip variant="iconBg" label="локация" iconName="location_on">
            {user.location}
          </ProfileChip>
        )}
      </div>
    </div>
  );
};
