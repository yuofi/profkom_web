import type { FC } from "react";
import styles from "./Avatar.module.css";
import clsx from "clsx";
import { Image } from "../Image/Image";

const DEFAULT_AVATAR = "/avatars/default.svg";

interface AvatarProps {
  src?: string;
  size?: number;
  mode?: "view" | "disable";
  className?: string;
  loading?: "lazy" | "eager";
  /** The person shown: the photo is named «Фото: <имя>», without it «Фото профиля». */
  name?: string;
  /** "" where the avatar only accompanies a name shown next to it and opens nothing:
   *  a zoomable avatar is a button and needs its name. */
  alt?: string;
}

export const Avatar: FC<AvatarProps> = ({
  src,
  size = 64,
  mode = "view",
  className,
  loading,
  name,
  alt,
}) => {
  return (
    <div
      className={clsx(styles.avatar, className)}
      style={{
        width: `${size}px`,
        height: `${size}px`,
        minWidth: `${size}px`,
        minHeight: `${size}px`,
        maxWidth: `${size}px`,
        maxHeight: `${size}px`,
        borderRadius: "50%",
        overflow: "hidden",
        flexShrink: 0,
        aspectRatio: "1 / 1",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        position: "relative",
      }}
    >
      <Image
        src={src?.trim() || DEFAULT_AVATAR}
        alt={alt ?? (name ? `Фото: ${name}` : "Фото профиля")}
        className={styles.image}
        disableModal={mode === "disable"}
        loading={loading}
        onError={(event) => {
          if (!event.currentTarget.src.endsWith(DEFAULT_AVATAR)) event.currentTarget.src = DEFAULT_AVATAR;
        }}
      />
    </div>
  );
};
