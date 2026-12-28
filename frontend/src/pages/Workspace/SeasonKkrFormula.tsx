import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MarkdownContent } from "../../components/Workspace/MarkdownContent";
import { QueryState } from "../../components/Workspace/WorkspaceUI";
import { useUnsavedChanges } from "../../components/Workspace/unsavedChangesHooks";
import {
  kkrApi,
  type FormulaImpact,
  type FormulaRules,
  type SeasonFormula,
} from "../../utils/api/kkr.api";
import { userMessage } from "../../utils/api/messages";
import { criteriaKeys, criteriaLabels } from "../../utils/kkrCriteria";
import { metricValue } from "./seasonAnalyticsView";
import w from "../../components/Workspace/Workspace.module.css";
import u from "./SeasonWorkspace.module.css";

const parameters = [
  { key: "urgency_bonus", label: "Максимальная надбавка за срочность", min: 0, max: 5 },
  { key: "late_days", label: "Дней просрочки до нулевого балла", min: 0.01, max: 365 },
  { key: "high_evaluation_factor", label: "Множитель при оценке 1,5", min: 1, max: 5 },
] as const;

const scoreEquation = String.raw`
$$
\text{ККР} = h \cdot c \cdot P \cdot U \cdot R
$$

$h$ — часы, $c$ — коэффициент источника, $P$ — произведение множителей отмеченных признаков.
`;

const evaluationEquation = String.raw`
$$
R = \begin{cases}
-1 & e = -1 \\
0 & e = 0 \\
L & e = 1 \\
m \cdot L & e = 1{,}5
\end{cases}
$$

$e$ — оценка, $m$ — множитель для оценки 1,5, $L$ — доля балла после штрафа.
`;

const timingEquations = String.raw`
$$
\begin{aligned}
U &= 1 + \frac{a}{\sqrt{d}} \\[4pt]
L &= \max\left(0,\, 1 - \frac{\ell}{T}\right)
\end{aligned}
$$

$a$ — максимальная надбавка за срочность, $d$ — число календарных дней от планового начала задачи до дедлайна включительно, $\ell$ — дни просрочки к расчётной дате завершения, $T$ — срок, за который просрочка обнуляет балл.

Если плановое начало задачи не указано, срок считают от даты создания. Для особых заслуг срок считают от даты выдачи.

ККР считается по календарным дням в Москве. Дата выполнения определяется по последнему переходу в статус «Выполнена» до закрытия задачи. Если такого перехода не было, берётся дата закрытия. Для исполнителя с ручной правкой используется указанная при оценке дата. Задачи со статусом «Отменена» не дают ККР.

Без дедлайна $U = L = 1$.
`;

export function SeasonKkrFormula({ seasonId }: { seasonId: string }) {
  const query = useQuery({
    queryKey: ["season-kkr-formula", seasonId],
    queryFn: () => kkrApi.formula(seasonId),
  });
  return (
    <QueryState loading={query.isLoading} error={query.error} retry={() => void query.refetch()}>
      {query.data && (
        <FormulaForm
          key={`${seasonId}:${query.data.revision}:${query.data.can_edit}`}
          seasonId={seasonId}
          saved={query.data}
        />
      )}
    </QueryState>
  );
}

function FormulaForm({ seasonId, saved }: { seasonId: string; saved: SeasonFormula }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState(saved.rules),
    [reason, setReason] = useState("");
  const [impact, setImpact] = useState<FormulaImpact | null>(null);
  const [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved.rules) || !!reason;
  const update = (rules: FormulaRules) => {
    setDraft(rules);
    setImpact(null);
    setError("");
  };
  const discard = () => {
    update(saved.rules);
    setReason("");
  };
  const preview = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setImpact(null);
    setError("");
    try {
      setImpact(
        await kkrApi.previewFormula(seasonId, { rules: draft, expected_revision: saved.revision }),
      );
    } catch (failure) {
      setError(userMessage(failure));
    } finally {
      setPending(false);
    }
  };
  const save = async () => {
    if (!impact || !reason.trim()) {
      setError("Сначала проверьте пересчёт и укажите причину изменения.");
      return false;
    }
    if (pending) return false;
    setPending(true);
    setError("");
    try {
      const formula = await kkrApi.saveFormula(seasonId, {
        rules: draft,
        expected_revision: saved.revision,
        expected_summary_version: impact.summary_version,
        reason: reason.trim(),
      });
      client.setQueryData(["season-kkr-formula", seasonId], formula);
      setReason("");
      setImpact(null);
      await Promise.all(
        [
          "summary",
          "assessments",
          "season-statistics",
          "analytics",
          "kkr-history",
          "masterBonuses",
          "block-kkr",
          "event-kkr",
        ].map((key) => client.invalidateQueries({ queryKey: [key] })),
      );
      return true;
    } catch (failure) {
      setImpact(null);
      setError(userMessage(failure));
      return false;
    } finally {
      setPending(false);
    }
  };
  useUnsavedChanges({
    dirty: saved.can_edit && dirty,
    busy: pending,
    label: "Правила расчёта ККР",
    save,
    discard,
  });

  return (
    <form className={u.stack} onSubmit={(event) => void preview(event)}>
      <section className={u.formulaSheet} aria-label="Формула ККР">
        <div className={u.formulaMain}>
          <span className={w.muted}>Версия {saved.revision}</span>
          <MarkdownContent body={scoreEquation} />
        </div>
        <div className={u.formulaParts}>
          <section className={u.formulaPart}>
            <h3>Оценка</h3>
            <MarkdownContent body={evaluationEquation} />
          </section>
          <section className={u.formulaPart}>
            <h3>Срочность и просрочка</h3>
            <MarkdownContent body={timingEquations} />
          </section>
        </div>
        <p className={u.formulaNote}>Без часов или оценки ККР не начисляется.</p>
      </section>
      <div className={u.overviewColumns}>
        <section className={u.panel}>
          <h3>Оценка и сроки</h3>
          {parameters.map(({ key, label, min, max }) => (
            <label key={key} className={w.field}>
              {label}
              <input
                type="number"
                min={min}
                max={max}
                step="any"
                value={Number.isNaN(draft[key]) ? "" : draft[key]}
                required
                disabled={pending || !saved.can_edit}
                onChange={(event) => update({ ...draft, [key]: event.target.valueAsNumber })}
              />
            </label>
          ))}
        </section>
        <section className={u.panel}>
          <h3>Признаки задачи</h3>
          {criteriaKeys.map((key) => (
            <label key={key} className={w.field}>
              {criteriaLabels[key]}
              <input
                type="number"
                min={0}
                max={5}
                step="any"
                value={Number.isNaN(draft.criteria_factors[key]) ? "" : draft.criteria_factors[key]}
                required
                disabled={pending || !saved.can_edit}
                onChange={(event) =>
                  update({
                    ...draft,
                    criteria_factors: {
                      ...draft.criteria_factors,
                      [key]: event.target.valueAsNumber,
                    },
                  })
                }
              />
            </label>
          ))}
        </section>
      </div>
      {saved.can_edit && (
        <div className={u.stack}>
          <div>
            <button type="submit" className={w.button} disabled={pending}>
              Предпросмотр пересчёта
            </button>
          </div>
          {impact && (
            <div className={u.panel} role="status">
              <p>
                <strong>
                  {impact.changed} из {impact.evaluated}
                </strong>
                {" начислений по задачам и заслугам изменятся."}
              </p>
              <p>
                {"Сумма до коэффициентов источников: "}
                <strong>
                  {metricValue(impact.before)} → {metricValue(impact.after)}
                </strong>
              </p>
              <p>
                {
                  "Пример: 4 часа, оценка 1,5, творческая задача, срок 4 календарных дня, сдача на день позже. Результат: "
                }
                <strong>{metricValue(impact.example)} ККР</strong>.
              </p>
            </div>
          )}
          {impact && dirty && (
            <label className={w.field}>
              Причина изменения
              <textarea
                value={reason}
                maxLength={500}
                disabled={pending}
                onChange={(event) => setReason(event.target.value)}
              />
            </label>
          )}
          {impact && dirty && (
            <div>
              <button
                type="button"
                className={`${w.button} ${w.primary}`}
                disabled={pending || !reason.trim()}
                onClick={() => void save()}
              >
                Применить к сезону
              </button>
            </div>
          )}
        </div>
      )}
      {error && (
        <p className={w.error} role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
