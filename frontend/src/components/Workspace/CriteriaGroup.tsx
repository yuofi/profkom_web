import { useId, type FocusEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { kkrApi } from "../../utils/api/kkr.api";
import type { Criteria } from "../../utils/api/contract";
import { criteriaFactors, criteriaKeys, criteriaLabels } from "../../utils/kkrCriteria";
import { metricValue } from "../../pages/Workspace/seasonAnalyticsView";
import s from "./CriteriaGroup.module.css";

type Key = keyof Criteria;

/**
 * The KKR criteria as equal tiles (owner A1, variant Б): one look and the same names in the KKR
 * window, the merit form, the correction of closed results and the template editor. Each tile is a
 * real checkbox named by its criterion; the multiplier beside the name is its description.
 */
interface CriteriaProps {
  legend?: string;
  /** The criteria shown, in the table's order unless a form says otherwise. */
  keys?: readonly Key[];
  checked: (key: Key) => boolean;
  onChange: (key: Key, value: boolean) => void;
  disabled?: boolean;
  onBlur?: (event: FocusEvent<HTMLInputElement>) => void;
  seasonId?: string | null;
}

export function CriteriaGroup({ seasonId, ...props }: CriteriaProps) {
  return seasonId ? <SeasonCriteriaTiles {...props} seasonId={seasonId} /> : <CriteriaTiles {...props} factors={criteriaFactors} />;
}

function SeasonCriteriaTiles({ seasonId, ...props }: CriteriaProps & { seasonId: string }) {
  const formula = useQuery({ queryKey: ["season-kkr-formula", seasonId], queryFn: () => kkrApi.formula(seasonId) });
  return <CriteriaTiles {...props} factors={formula.data?.rules.criteria_factors} />;
}

function CriteriaTiles({ legend = "Признаки задачи", keys = criteriaKeys, checked, onChange, disabled = false, onBlur, factors }: CriteriaProps & { factors?: Record<Key, number> }) {
  const id = useId();
  return (
    <fieldset className={s.group} disabled={disabled}>
      <legend className={s.legend}>{legend}</legend>
      <div className={s.frame}>
        <div className={s.tiles}>
          {keys.map((key) => (
            <label key={key} className={s.tile}>
              <input type="checkbox" name={key} value="true" checked={checked(key)} onBlur={onBlur}
                aria-labelledby={`${id}-${key}`} aria-describedby={factors ? `${id}-${key}-factor` : undefined}
                onChange={(event) => onChange(key, event.target.checked)} />
              {/* The multiplier floats at the right of the name's first line, so the lines below it
                  take the tile's whole width and a long word stays whole. */}
              <span className={s.text}>
                {factors && <span className={s.factor} id={`${id}-${key}-factor`}>×{metricValue(factors[key])}</span>}
                <span id={`${id}-${key}`}>{criteriaLabels[key]}</span>
              </span>
            </label>
          ))}
        </div>
      </div>
    </fieldset>
  );
}
