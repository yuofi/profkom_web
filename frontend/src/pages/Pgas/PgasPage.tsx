import { Link, useLocation } from "react-router-dom";
import { pilotPath } from "../../utils/routes";
import { Pilot } from "./Pilot";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { FormikProvider } from "formik";
import { useGuardedAction } from "../../components/Workspace/unsavedChangesHooks";
import { pgasApi } from "../../utils/api/pgas.api";
import { apiUrl } from "../../utils/api";
import { uploadFile } from "../../utils/s3-utils";
import { fileAccept, fileMetadata } from "../../utils/filePolicy";
import { can, useSession } from "../../utils/session";
import { useForm } from "../../components/Form/Form";
import { Badge, Empty, Glyph, Loading, Page } from "../../components/Workspace/WorkspaceUI";
import type { PgasEntryOut } from "../../utils/api/types";
import s from "../../components/Workspace/Workspace.module.css";
import styles from "./PgasPage.module.css";
import type { IconName } from "../../components/icons";
import { userMessage } from "../../utils/api/messages";
import { AnchoredPopover } from "../../components/Workspace/AnchoredPopover";
import { FileButton } from "../../components/Workspace/FileButton";
import { isBackdropClick, useModalDialog } from "../../components/Workspace/useModalDialog";

const CURRENT_YEAR = new Date().getFullYear();
// Годы для выпадающего списка: следующий год и семь предыдущих
const YEAR_OPTIONS = Array.from({ length: 9 }, (_, i) => CURRENT_YEAR + 1 - i);

type SortType = "default" | "alphabet" | "year";

const SORT_OPTIONS: Array<{ value: SortType; label: string }> = [
  { value: "default", label: "По умолчанию" },
  { value: "alphabet", label: "По алфавиту" },
  { value: "year", label: "По году" },
];

const PgasValidationSchema = z.object({
  title: z.string().min(1, "Название мероприятия обязательно"),
  year: z
    .number({ message: "Выберите год" })
    .int()
    .min(1900, "Некорректный год")
    .max(2200, "Некорректный год"),
  half_year: z
    .string()
    .refine((value): boolean => value === "1" || value === "2", "Выберите период документа"),
});

const getFileIcon = (fileType = ""): IconName => {
  if (fileType.includes("pdf")) return "picture_as_pdf";
  if (fileType.startsWith("image/")) return "image";
  return "description";
};

const periodLabel = (period?: number | null) =>
  period === 1 ? "Январь–май" : period === 2 ? "Июнь–декабрь" : "Не указан";

function PeriodEditor({ entry }: { entry: PgasEntryOut }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const [snapshot, setSnapshot] = useState<PgasEntryOut | null>(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const mutation = useMutation({
    mutationFn: (value: 1 | 2) =>
      pgasApi.period(snapshot!.entry_id, value, snapshot!.revision ?? 1),
    onSuccess: () => {
      setSnapshot(null);
      setError("");
      void queryClient.invalidateQueries({ queryKey: ["pgas"] });
    },
    onError: (failure) => {
      setError(userMessage(failure));
      void queryClient.invalidateQueries({ queryKey: ["pgas"] });
    },
  });
  const refresh = async () => {
    setRefreshing(true);
    try {
      const entries = await queryClient.fetchQuery({ queryKey: ["pgas"], queryFn: pgasApi.getAll });
      const current = entries.find((item) => item.entry_id === entry.entry_id);
      if (current) {
        setSnapshot(current);
        setError("");
      } else setError("Документ уже удалён. Закройте окно.");
    } catch (failure) {
      setError(userMessage(failure));
    } finally {
      setRefreshing(false);
    }
  };
  const busy = mutation.isPending || refreshing;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={styles.periodEdit}
        aria-label={`Изменить период документа «${entry.title}»`}
        aria-expanded={!!snapshot}
        onClick={() => {
          setSnapshot(entry);
          setError("");
        }}
      >
        <Glyph name="edit" />
      </button>
      <AnchoredPopover
        open={!!snapshot}
        anchorRef={anchor}
        label="Период документа"
        width={300}
        busy={busy}
        onRequestClose={() => setSnapshot(null)}
      >
        <p className={s.muted}>{entry.title}</p>
        <div className={styles.periodChoices}>
          {([1, 2] as const).map((value) => (
            <button
              key={value}
              type="button"
              className={s.button}
              aria-pressed={snapshot?.half_year === value}
              disabled={busy || !!error || snapshot?.half_year === value}
              onClick={() => mutation.mutate(value)}
            >
              {periodLabel(value)}
            </button>
          ))}
        </div>
        {error && (
          <>
            <p role="alert" className={s.error}>
              {error}
            </p>
            <button
              type="button"
              className={s.button}
              disabled={busy}
              onClick={() => void refresh()}
            >
              Перечитать данные
            </button>
          </>
        )}
      </AnchoredPopover>
    </>
  );
}

export const PgasPage = () => {
  const { session } = useSession();
  const { search } = useLocation();
  const pilot = !!(session?.pgas_admin || session?.service_account);
  if (!new URLSearchParams(search).has("archive")) return <Pilot review={!pilot} />;
  return <PgasArchive pilot={pilot} />;
};

const PgasArchive = ({ pilot }: { pilot: boolean }) => {
  const queryClient = useQueryClient();
  const scope = useId();
  const requestClose = useGuardedAction(scope);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const modal = useModalDialog(isModalOpen);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [sortType, setSortType] = useState<SortType>("default");
  const [yearFilter, setYearFilter] = useState("all");
  const [periodFilter, setPeriodFilter] = useState("all");
  // On a phone the filters fold under one summary, as on the contacts page (PE-28).
  const [filtersOpen, setFiltersOpen] = useState(
    () =>
      typeof window.matchMedia !== "function" || window.matchMedia("(min-width: 769px)").matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(min-width: 769px)");
    const sync = (event: MediaQueryListEvent) => {
      if (event.matches) setFiltersOpen(true);
    };
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  const activeFilters = [
    yearFilter !== "all",
    periodFilter !== "all",
    sortType !== "default",
  ].filter(Boolean).length;

  const { session } = useSession();
  // The chair, deputies and pgas_admin edit (decision 14); the server decides it.
  const canManage = can(session, "manage_pgas");

  const {
    data: entries,
    isLoading,
    isError,
  } = useQuery({
    queryKey: ["pgas"],
    queryFn: pgasApi.getAll,
  });

  const sortedEntries = useMemo(() => {
    if (!entries) return [];

    const result = entries.filter(
      (entry) =>
        (yearFilter === "all" || entry.year === Number(yearFilter)) &&
        (periodFilter === "all" ||
          (periodFilter === "unknown"
            ? entry.half_year == null
            : entry.half_year === Number(periodFilter))),
    );

    if (sortType === "alphabet") {
      result.sort((a, b) => a.title.localeCompare(b.title, "ru"));
    } else if (sortType === "year") {
      result.sort((a, b) => b.year - a.year);
    }

    // "По умолчанию" — порядок, в котором записи лежат в базе (новые первыми)
    return result;
  }, [entries, sortType, yearFilter, periodFilter]);
  const filterYears = useMemo(
    () => [...new Set(entries?.map((entry) => entry.year) ?? [])].sort((a, b) => b - a),
    [entries],
  );

  const createMutation = useMutation({
    mutationFn: async (values: { title: string; year: number; half_year: string }) => {
      if (!selectedFile) {
        throw new Error("Прикрепите файл");
      }
      const file_url = await uploadFile("pgas", selectedFile);
      return pgasApi.create({
        title: values.title,
        year: values.year,
        file_url,
        file_name: selectedFile.name,
        file_type: selectedFile.type,
        half_year: Number(values.half_year) as 1 | 2,
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["pgas"] });
      closeModal();
    },
  });

  const deleteMutation = useMutation({
    mutationFn: pgasApi.delete,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["pgas"] });
    },
  });

  const { formik, globalError } = useForm({
    initialValues: {
      title: "",
      year: CURRENT_YEAR,
      half_year: "",
    },
    validationSchema: PgasValidationSchema,
    protectChanges: {
      enabled: isModalOpen,
      scope,
      label: "Документ ПГАС",
      externalDirty: !!selectedFile,
      externalBusy: createMutation.isPending,
      discard: () => resetFile(),
    },
    onSubmit: async (values) => {
      if (!selectedFile) return; // reported beside the file button
      await createMutation.mutateAsync(values);
    },
  });
  const isSaving = formik.isSubmitting || createMutation.isPending;

  const resetFile = () => {
    setSelectedFile(null);
    setFileError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const openModal = () => {
    if (isSaving) return;
    resetFile();
    setIsModalOpen(true);
  };

  const closeModal = () => {
    setIsModalOpen(false);
    resetFile();
    formik.resetForm();
  };

  const requestModalClose = () => {
    if (!isSaving) requestClose(closeModal);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isSaving) return;
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      fileMetadata("pgas", file);
    } catch (error) {
      setSelectedFile(null);
      setFileError(error instanceof Error ? error.message : "Неподдерживаемый файл");
      return;
    }

    setFileError(null);
    setSelectedFile(file);
  };

  const handleDelete = (entry: PgasEntryOut) => {
    if (window.confirm(`Вы уверены, что хотите удалить запись "${entry.title}"?`)) {
      deleteMutation.mutate(entry.entry_id);
    }
  };

  return (
    <Page
      title="ПГАС"
      description="Документы для ПГАС"
      actions={
        canManage && (
          <button className={s.button} disabled={isSaving} onClick={openModal}>
            <Glyph name="upload" />
            Загрузить файл
          </button>
        )
      }
    >
      <Link className={`${s.button} ${styles.backToCollection}`} to={pilotPath(!pilot)}>
        ← {pilot ? "Вернуться к сбору" : "Мои документы"}
      </Link>
      <title>ПГАС | Профком ВМК</title>
      <details
        className={`${s.details} ${s.filterDetails}`}
        open={filtersOpen}
        onToggle={(event) => setFiltersOpen(event.currentTarget.open)}
      >
        <summary>Фильтры{activeFilters > 0 && ` · ${activeFilters}`}</summary>
        <div className={styles.filters}>
          <label className={s.field}>
            Год
            <select
              aria-label="Год документов"
              value={yearFilter}
              onChange={(event) => setYearFilter(event.target.value)}
            >
              <option value="all">Все годы</option>
              {filterYears.map((year) => (
                <option value={year} key={year}>
                  {year}
                </option>
              ))}
            </select>
          </label>
          <label className={s.field}>
            Период
            <select
              aria-label="Период документов"
              value={periodFilter}
              onChange={(event) => setPeriodFilter(event.target.value)}
            >
              <option value="all">Все периоды</option>
              <option value="1">Январь–май</option>
              <option value="2">Июнь–декабрь</option>
              <option value="unknown">Не указан</option>
            </select>
          </label>
          <label className={s.field}>
            Порядок
            <select value={sortType} onChange={(e) => setSortType(e.target.value as SortType)}>
              {SORT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </details>

      {isLoading ? (
        <Loading />
      ) : isError ? (
        <div role="alert" className={s.error}>
          <p>Не удалось загрузить список</p>
        </div>
      ) : sortedEntries.length === 0 ? (
        <Empty>
          {entries?.length ? "По выбранным фильтрам документов нет" : "Записи пока не добавлены"}
        </Empty>
      ) : (
        <div
          className={`${s.tableWrap} ${styles.tableWrap}`}
          tabIndex={0}
          role="region"
          aria-label="Документы ПГАС"
        >
          <table className={`${s.table} ${styles.table}`}>
            <thead>
              <tr>
                <th>Название мероприятия</th>
                <th>Год</th>
                <th>Период</th>
                <th>Файл</th>
                {canManage && <th aria-label="Действия"></th>}
              </tr>
            </thead>
            <tbody>
              {sortedEntries.map((entry) => (
                <tr key={entry.entry_id}>
                  <td className={styles.titleCell} title={entry.title}>
                    {entry.title}
                  </td>
                  <td className={styles.yearCell}>
                    <Badge tone="yellow">{entry.year}</Badge>
                  </td>
                  <td className={styles.periodTd}>
                    <span className={styles.periodCell}>
                      {periodLabel(entry.half_year)}
                      {canManage && <PeriodEditor entry={entry} />}
                    </span>
                  </td>
                  <td className={styles.fileCell}>
                    <a
                      className={styles.fileLink}
                      href={apiUrl(entry.file_url)}
                      target="_blank"
                      rel="noopener noreferrer"
                      download
                    >
                      <Glyph name={getFileIcon(entry.file_type)} />
                      <span className={styles.fileName}>{entry.file_name || "Скачать"}</span>
                    </a>
                  </td>
                  {canManage && (
                    <td className={styles.actionCell}>
                      <button
                        className={`${s.button} ${s.danger} ${styles.deleteButton}`}
                        onClick={() => handleDelete(entry)}
                        title="Удалить"
                        aria-label={`Удалить запись «${entry.title}»`}
                      >
                        <Glyph name="delete" />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {isModalOpen && (
        <dialog
          ref={modal}
          className={styles.modal}
          aria-labelledby="pgas-upload-title"
          onCancel={(event) => {
            event.preventDefault();
            requestModalClose();
          }}
          onClick={(event) => {
            if (isBackdropClick(event)) requestModalClose();
          }}
        >
          <div className={styles.modalHeader}>
            <h3 id="pgas-upload-title">Загрузить файл</h3>
            <button
              type="button"
              className={s.button}
              disabled={isSaving}
              onClick={requestModalClose}
              aria-label="Закрыть"
            >
              <Glyph name="close" />
            </button>
          </div>

          <FormikProvider value={formik}>
            {/* All mistakes at once: no native required, Formik touches every field and the file is checked too. */}
            <form
              className={s.form}
              noValidate
              onSubmit={(event) => {
                if (!selectedFile && !fileError) setFileError("Прикрепите файл");
                formik.handleSubmit(event);
              }}
            >
              <fieldset className={s.formFields} disabled={isSaving}>
                <label className={s.field}>
                  Название мероприятия
                  <input
                    name="title"
                    value={formik.values.title}
                    onChange={formik.handleChange}
                    onBlur={formik.handleBlur}
                  />
                  {formik.touched.title && formik.errors.title && (
                    <span className={s.fieldError}>{String(formik.errors.title)}</span>
                  )}
                </label>

                <label className={s.field}>
                  Год
                  <select
                    name="year"
                    value={formik.values.year}
                    onChange={(e) => formik.setFieldValue("year", Number(e.target.value))}
                    onBlur={formik.handleBlur}
                  >
                    {YEAR_OPTIONS.map((year) => (
                      <option key={year} value={year}>
                        {year}
                      </option>
                    ))}
                  </select>
                  {formik.touched.year && formik.errors.year && (
                    <span className={s.fieldError}>{String(formik.errors.year)}</span>
                  )}
                </label>

                <label className={s.field}>
                  Период документа
                  <select
                    name="half_year"
                    value={formik.values.half_year}
                    onChange={formik.handleChange}
                    onBlur={formik.handleBlur}
                  >
                    <option value="">Выберите период…</option>
                    <option value="1">Январь–май</option>
                    <option value="2">Июнь–декабрь</option>
                  </select>
                  {formik.touched.half_year && formik.errors.half_year && (
                    <span className={s.fieldError}>{String(formik.errors.half_year)}</span>
                  )}
                </label>

                <div className={s.field}>
                  <span id="pgas-file-label">Файл документа</span>
                  <FileButton
                    labelledBy="pgas-file-label"
                    fileName={selectedFile?.name}
                    accept={fileAccept("pgas")}
                    inputRef={fileInputRef}
                    onChange={handleFileChange}
                    invalid={!!fileError}
                    describedBy={fileError ? "pgas-file-error" : undefined}
                  />
                </div>

                {fileError && (
                  <p id="pgas-file-error" role="alert" className={s.fieldError}>
                    {fileError}
                  </p>
                )}

                {globalError && (
                  <p role="alert" className={s.fieldError}>
                    {globalError}
                  </p>
                )}

                <div className={styles.modalActions}>
                  <button className={s.button} type="button" onClick={requestModalClose}>
                    Отмена
                  </button>
                  <button
                    className={`${s.button} ${s.primary}`}
                    type="submit"
                    disabled={formik.isSubmitting}
                  >
                    {formik.isSubmitting ? "Загрузка..." : "Загрузить"}
                  </button>
                </div>
              </fieldset>
            </form>
          </FormikProvider>
        </dialog>
      )}
    </Page>
  );
};
