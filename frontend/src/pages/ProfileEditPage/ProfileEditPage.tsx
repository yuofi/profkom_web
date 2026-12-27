import { useState, useEffect, useId, useRef } from "react";
import { useQueryClient, useMutation, useQuery } from "@tanstack/react-query";
import { useMe } from "../../utils/me";
import { useSession } from "../../utils/session";
import { authApi } from "../../utils/api/auth.api";
import {
  profileFeaturesApi,
  type AvatarSelection,
  type ProfileEditorData,
} from "../../utils/api/profileFeatures.api";
import { ProfileAvatarDraft } from "../../components/Workspace/ProfileAvatarDraft";
import { FormTextField } from "../../components/Form/FormTextFiled";
import { FormSelectField } from "../../components/Form/FormSelectField";
import { genderChoices, genderField, fundingLabels, personName } from "../../utils/contactFields";
import { useForm } from "../../components/Form/Form";
import { FormikProvider } from "formik";
import { Button } from "../../components/Button/Button";
import { Page, Card, RouteLink, QueryState } from "../../components/Workspace/WorkspaceUI";
import s from "../../components/Workspace/Workspace.module.css";
import { Icon } from "../../components/Icon";
import { Avatar } from "../../components/Avatar/Avatar";
import { ProfileValidationSchema, ChangePasswordValidationSchema } from "../../utils/zod";
import styles from "./ProfileEditPage.module.css";
import type { ProfileUpdate } from "../../utils/api/types";
import {
  useGuardedAction,
  useUnsavedChanges,
} from "../../components/Workspace/unsavedChangesHooks";
import { isBackdropClick, useModalDialog } from "../../components/Workspace/useModalDialog";

export const ProfileEditPage = () => {
  const user = useMe();
  const queryClient = useQueryClient();
  const profileSaved = useRef(false);
  const passwordSaved = useRef(false);
  const passwordScope = useId();
  const requestLeave = useGuardedAction(passwordScope);
  // The service account's name and address are the server's, its password the server's settings
  // (backend/docs/SERVICE_ACCOUNT.md): no form to fill, nothing to read for it.
  const { session } = useSession(),
    service = !!session?.service_account;
  const editorQuery = useQuery({
    queryKey: ["profileEditor"],
    queryFn: profileFeaturesApi.editor,
    enabled: !!session && !service,
  });
  const baseline = useRef<ProfileEditorData | null>(null);
  const [avatar, setAvatar] = useState<AvatarSelection | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const avatarDrafts = useRef(new Set<string>());
  const discardAvatarDrafts = () => {
    for (const id of avatarDrafts.current)
      void profileFeaturesApi.discardAvatar(id).catch(() => {});
    avatarDrafts.current.clear();
    setAvatar(null);
  };
  useEffect(
    () => () => {
      for (const id of avatarDrafts.current)
        void profileFeaturesApi.discardAvatar(id).catch(() => {});
      avatarDrafts.current.clear();
    },
    [],
  );

  const [isPasswordModalOpen, setIsPasswordModalOpen] = useState(false);
  const passwordDialog = useModalDialog(isPasswordModalOpen);
  const passwordTitleId = useId();
  const hasPassword = user?.has_password ?? true;

  const updateMutation = useMutation({
    mutationFn: (data: ProfileUpdate) => {
      if (!baseline.current) throw Error("Дождитесь загрузки профиля");
      return profileFeaturesApi.saveEditor(baseline.current, data, avatar);
    },
    onSuccess: (saved) => {
      baseline.current = saved;
      if (avatar && "file_id" in avatar) avatarDrafts.current.delete(avatar.file_id);
      discardAvatarDrafts();
      queryClient.invalidateQueries({ queryKey: ["currentUser"] });
      queryClient.invalidateQueries({ queryKey: ["contacts"] });
      queryClient.setQueryData(["profileEditor"], saved);
    },
  });

  const { formik: profileFormik, globalError: profileError } = useForm({
    errorTexts: { 409: "Эта почта уже зарегистрирована." },
    initialValues: {
      surname: user?.surname || "",
      name: user?.name || "",
      patronymic: user?.patronymic || "",
      group_number: user?.group_number ? String(user.group_number) : "",
      gender: user?.gender === "unspecified" ? "" : (user?.gender ?? ""),
      budget: user?.budget ? "Бюджет" : "Контракт",
      location: user?.location || "",
      phone: user?.phone || "",
      tg: user?.tg || "",
      email: user?.email || "",
      vk: user?.vk || "",
      photo_url: user?.photo_url || "",
    },
    validationSchema: ProfileValidationSchema,
    onSubmit: async (values, actions) => {
      profileSaved.current = false;
      if (!user) return;
      const clean = ProfileValidationSchema.parse(values);
      const updateData: ProfileUpdate = {
        surname: clean.surname,
        name: clean.name,
        patronymic: clean.patronymic,
        group_number: clean.group_number,
        location: values.location,
        phone: clean.phone,
        vk: clean.vk,
        tg: clean.tg,
        email: clean.email,
        gender: genderField.parse(clean.gender),
        budget: values.budget === "Бюджет",
      };
      await updateMutation.mutateAsync(updateData);
      actions.resetForm({
        values: {
          ...values,
          surname: clean.surname,
          name: clean.name,
          group_number: clean.group_number,
          phone: clean.phone ?? "",
          patronymic: clean.patronymic,
          tg: clean.tg ?? "",
          vk: clean.vk ?? "",
        },
      });
      profileSaved.current = true;
    },
  });

  useEffect(() => {
    const saved = editorQuery.data;
    if (saved && baseline.current === null) {
      baseline.current = saved;
      const contact = saved.contact;
      profileFormik.resetForm({
        values: {
          surname: contact.surname || "",
          name: contact.name || "",
          patronymic: contact.patronymic || "",
          gender: contact.gender === "unspecified" ? "" : (contact.gender ?? ""),
          group_number: contact.group_number ? String(contact.group_number) : "",
          budget: contact.budget ? "Бюджет" : "Контракт",
          location: contact.location || "",
          phone: contact.phone || "",
          tg: contact.tg || "",
          email: contact.email || "",
          vk: contact.vk || "",
          photo_url: contact.photo_url || "",
        },
      });
    }
    // This initializes the saved editor once; refetch never replaces a user's draft/baseline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorQuery.data]);

  useEffect(() => {
    if (user && !profileFormik.dirty) {
      profileFormik.resetForm({
        values: {
          surname: user.surname || "",
          name: user.name || "",
          patronymic: user.patronymic || "",
          group_number: user.group_number ? String(user.group_number) : "",
          gender: user.gender === "unspecified" ? "" : (user.gender ?? ""),
          budget: user.budget ? "Бюджет" : "Контракт",
          location: user.location || "",
          phone: user.phone || "",
          tg: user.tg || "",
          email: user.email || "",
          vk: user.vk || "",
          photo_url: user.photo_url || "",
        },
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  const {
    formik: passwordFormik,
    globalError: passwordError,
    isSuccess: passwordSuccess,
    setIsSuccess: setPasswordSuccess,
  } = useForm({
    errorTexts: { 400: "Неверный текущий пароль." },
    initialValues: {
      oldPassword: "",
      newPassword: "",
      newPasswordAgain: "",
    },
    validationSchema: ChangePasswordValidationSchema,
    onSubmit: async (values, actions) => {
      passwordSaved.current = false;
      if (hasPassword && !values.oldPassword) {
        throw new Error("Заполните старый пароль");
      }

      await authApi.changePassword({
        old_password: hasPassword ? values.oldPassword || "" : "",
        new_password: values.newPassword,
      });
      setPasswordSuccess(true);
      actions.resetForm();
      passwordSaved.current = true;
    },
  });

  // Handle closing modal and resetting password form
  const handleClosePasswordModal = () => {
    if (passwordFormik.isSubmitting) return;
    requestLeave(() => {
      setIsPasswordModalOpen(false);
      passwordFormik.resetForm();
    });
  };
  useUnsavedChanges({
    dirty: profileFormik.dirty || avatar !== null,
    busy: profileFormik.isSubmitting || avatarBusy,
    label: "Данные профиля",
    save: async () => {
      profileSaved.current = false;
      await profileFormik.submitForm();
      return profileSaved.current;
    },
    discard: () => {
      profileFormik.resetForm();
      discardAvatarDrafts();
    },
  });
  useUnsavedChanges({
    dirty: isPasswordModalOpen && passwordFormik.dirty,
    busy: passwordFormik.isSubmitting,
    label: "Изменение пароля",
    scope: passwordScope,
    save: async () => {
      passwordSaved.current = false;
      await passwordFormik.submitForm();
      return passwordSaved.current;
    },
    discard: () => passwordFormik.resetForm(),
  });

  if (!user) return null;
  if (service)
    return (
      <Page
        title="Редактирование профиля"
        description="Сервисный аккаунт не показывается в контактах."
        actions={<RouteLink to="/profile">К профилю</RouteLink>}
      >
        <title>Редактирование профиля | Профком ВМК</title>
        <Card title="Данные аккаунта">
          <p className={s.muted}>
            Данные сервисного аккаунта задаёт сервер: имя и адрес — при первом запуске, пароль — в
            настройках сервера. Здесь их не меняют.
          </p>
        </Card>
      </Page>
    );

  return (
    <Page
      title="Редактирование профиля"
      description="Ваши данные видят участники Профкома в контактах."
      actions={<RouteLink to="/profile">К профилю</RouteLink>}
    >
      <title>Редактирование профиля | Профком ВМК</title>
      <QueryState loading={editorQuery.isLoading} error={editorQuery.error}>
        {editorQuery.error && (
          <button
            type="button"
            className={s.button}
            onClick={() => {
              baseline.current = null;
              void editorQuery.refetch();
            }}
          >
            Перечитать профиль
          </button>
        )}
      </QueryState>
      <FormikProvider value={profileFormik}>
        <form className={styles.form} onSubmit={profileFormik.handleSubmit}>
          <fieldset
            className={s.formFields}
            disabled={
              profileFormik.isSubmitting || avatarBusy || !editorQuery.data || !!editorQuery.error
            }
          >
            <div className={s.columns}>
              <div className={s.stack}>
                <Card title="Основная информация">
                  <div className={styles.person}>
                    <Avatar src={user.photo_url} size={64} mode="view" name={personName(user)} />
                    <p>{personName(user)}</p>
                  </div>
                  <div className={styles.fields}>
                    <FormTextField name="surname" label="Фамилия" color="on-surface" />
                    <FormTextField name="name" label="Имя" color="on-surface" />
                    <FormTextField name="patronymic" label="Отчество" color="on-surface" />
                    <FormSelectField name="gender" label="Пол" required options={genderChoices} />
                    <small className={s.muted}>
                      Участники смогут найти вас по этому фильтру в контактах.
                    </small>
                  </div>
                </Card>
                <ProfileAvatarDraft
                  value={avatar}
                  savedUrl={user.photo_url}
                  disabled={profileFormik.isSubmitting}
                  onBusy={setAvatarBusy}
                  onChange={(next) => {
                    if (
                      avatar &&
                      "file_id" in avatar &&
                      (!("file_id" in next) || avatar.file_id !== next.file_id)
                    ) {
                      const old = avatar.file_id;
                      avatarDrafts.current.delete(old);
                      void profileFeaturesApi.discardAvatar(old).catch(() => {});
                    }
                    if ("file_id" in next) avatarDrafts.current.add(next.file_id);
                    setAvatar(next);
                  }}
                />
              </div>
              <div className={s.stack}>
                <Card title="Данные об обучении">
                  <div className={styles.fields}>
                    <div className={styles.formGrid}>
                      <FormTextField name="group_number" label="Номер группы" color="on-surface" />
                      <FormSelectField
                        name="budget"
                        label="Форма обучения"
                        options={Object.values(fundingLabels).map((label) => ({
                          value: label,
                          label,
                        }))}
                      />
                    </div>
                    <FormTextField name="location" label="Место жительства" color="on-surface" />
                  </div>
                </Card>
                <Card title="Контактные данные">
                  <div className={styles.fields}>
                    <FormTextField name="phone" label="Телефон" type="tel" color="on-surface" />
                    <FormTextField name="tg" label="Telegram" color="on-surface" />
                    <FormTextField name="email" label="Почта" type="email" color="on-surface" />
                    <FormTextField name="vk" label="ВК (ссылка)" color="on-surface" />
                  </div>
                </Card>
                {/* The password is apart from the profile data: the last card, also on a phone (PE-25).
                    Администрирование is in the main menu. */}
                <Card title="Безопасность">
                  <div className={s.row}>
                    <button
                      type="button"
                      className={s.button}
                      onClick={() => setIsPasswordModalOpen(true)}
                    >
                      {hasPassword ? "Изменить пароль" : "Задать пароль"}
                    </button>
                  </div>
                </Card>
              </div>
            </div>
            {/* The way to save stays in sight under the fields, and tells what happened. */}
            <div className={styles.saveBar}>
              {profileError ? (
                <p role="alert" className={styles.saveError}>
                  {profileError}
                </p>
              ) : updateMutation.isSuccess && !profileFormik.dirty && avatar === null ? (
                <p role="status" className={s.success}>
                  Профиль успешно обновлён
                </p>
              ) : (
                <p className={s.muted}>
                  {profileFormik.dirty || avatar !== null
                    ? "Есть несохранённые изменения"
                    : "Изменений нет"}
                </p>
              )}
              <button
                type="submit"
                className={`${s.button} ${s.primary}`}
                disabled={profileFormik.isSubmitting || (!profileFormik.dirty && avatar === null)}
              >
                {profileFormik.isSubmitting ? "Сохраняем…" : "Сохранить"}
              </button>
            </div>
          </fieldset>
        </form>
      </FormikProvider>

      {/* Password Modal */}
      {isPasswordModalOpen && (
        <dialog
          ref={passwordDialog}
          className={styles.modalContent}
          aria-labelledby={passwordTitleId}
          onCancel={(event) => {
            event.preventDefault();
            handleClosePasswordModal();
          }}
          onClick={(event) => {
            if (isBackdropClick(event)) handleClosePasswordModal();
          }}
        >
          <div className={styles.modalHeader}>
            <h3 id={passwordTitleId}>Изменение пароля</h3>
            <button
              type="button"
              className={styles.closeBtn}
              disabled={passwordFormik.isSubmitting}
              onClick={handleClosePasswordModal}
              aria-label="Закрыть окно пароля"
            >
              <Icon name="close" size={24} />
            </button>
          </div>

          <FormikProvider value={passwordFormik}>
            <form className={styles.form} onSubmit={passwordFormik.handleSubmit}>
              <fieldset className={s.formFields} disabled={passwordFormik.isSubmitting}>
                {hasPassword && (
                  <FormTextField
                    name="oldPassword"
                    label="Старый пароль"
                    type="password"
                    isPassword
                    color="on-surface"
                  />
                )}
                <FormTextField
                  name="newPassword"
                  label="Новый пароль"
                  type="password"
                  isPassword
                  color="on-surface"
                />
                <FormTextField
                  name="newPasswordAgain"
                  label="Новый пароль ещё раз"
                  type="password"
                  isPassword
                  color="on-surface"
                />

                {passwordError && (
                  <div style={{ color: "var(--error)", fontSize: "14px" }}>{passwordError}</div>
                )}
                {passwordSuccess && (
                  <div style={{ color: "var(--primary)", fontSize: "14px" }}>
                    Пароль успешно {hasPassword ? "изменен" : "установлен"}!
                  </div>
                )}

                <div className={styles.modalActions}>
                  <button
                    type="button"
                    className={styles.cancelBtn}
                    onClick={handleClosePasswordModal}
                  >
                    Отмена
                  </button>
                  <Button variant="primary" type="submit" disabled={passwordFormik.isSubmitting}>
                    Сохранить
                  </Button>
                </div>
              </fieldset>
            </form>
          </FormikProvider>
        </dialog>
      )}
    </Page>
  );
};
